'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseArgs, isDeepStrictEqual } = require('node:util');
const topic = require('./topic_clipper');
const { buildSubtitleEvidence, linkClipEvidence } = require('./clipping/subtitle_evidence');
const { copyDigest } = require('./clipping/actor_review');
const { writeJsonAtomic } = require('./clipping/candidate_subtitles');
const { fileDigest, sourceSnapshot, assertRenderedRevision } = require('./clipping/source_snapshot');

const { publicDescription, revisionEvidence } = require('./clipping/rendered_revision_evidence');

const RENDERED_CLIP_MODES = new Set(['own_stream_fun_review', 'local_review', 'topic_candidate_manual_cut', 'manual_clip_queue']);

function sourceEvidenceHash(metadata) {
    // Keyword preflight owns the original source identity; a stale optional
    // actor review must not redefine it or prevent a fresh independent review.
    if (metadata.publicationKind === 'keyword_topic') return metadata.aiReview?.sourceSha256;
    return metadata.attributionReview?.sourceSha256 || metadata.grounding?.sourceSha256
        || metadata.selectionRejection?.sourceSha256 || metadata.aiReview?.sourceSha256
        || metadata.editorial?.copyGrounding?.sourceSha256 || metadata.manualRevisionSource?.sourceSha256;
}

// Own-stream selection historically hashes speaker-prefixed rows and their own
// ASR sidecar. Topic parsing strips those prefixes and links the plain SRT instead.
// Accept only an exact match to the saved identity; never replace its digest.
function readRenderedSourceEvidence(metadata) {
    const file = metadata.source.srtPath;
    const evidence = buildSubtitleEvidence(topic.parseTopicSrt(file).segments);
    const expected = sourceEvidenceHash(metadata);
    if (evidence.sourceSha256 === expected || metadata.mode !== 'own_stream_fun_review'
        || metadata.publicationKind === 'keyword_topic' || !/\.speaker\.srt$/iu.test(file)) return evidence;
    const parsed = require('./asr/asr_backends').parseSrt(file, 'own_stream_clip');
    const linked = require('./asr/evidence_sidecar').loadAsrEvidence(file, parsed.segments);
    for (const rows of [linked.segments, parsed.segments]) {
        const original = buildSubtitleEvidence(rows);
        if (original.sourceSha256 === expected) return original;
    }
    return evidence;
}

async function reviewCopy(metadata, options, evidence) {
    const window = metadata.window;
    const sourceKind = options.sourceKind || metadata.grounding?.sourceKind;
    if (!['live_speech', 'recount', 'playback', 'audience'].includes(sourceKind)) throw new Error('Confirm --source-kind before approving uncertain attribution');
    const originalCopy = metadata.attributionReview?.originalCopy || metadata.copy || {};
    const rawTags = options.tags ?? originalCopy.tags ?? metadata.upload?.tags;
    const tags = Array.from(new Set((Array.isArray(rawTags) ? rawTags : String(rawTags || '').split(/[,，、;；\r\n]+/u))
        .map(tag => String(tag || '').trim()).filter(Boolean)));
    const tagsProvided = options.tags !== undefined || originalCopy.tags !== undefined || metadata.upload?.tags !== undefined;
    if (tagsProvided && (!tags.length || tags.length > 10 || tags.some(tag => tag.length > 100))) throw new Error('Expected 1 to 10 valid upload tags');
    const copy = {
        title: options.title ?? metadata.copy?.title,
        description: publicDescription(metadata, options.description ?? originalCopy.description),
        coverText: options.coverText ?? metadata.copy?.coverText,
        ...(tags.length ? { tags } : {})
    };
    for (const key of ['title', 'description', 'coverText']) {
        copy[key] = String(copy[key] || '').replace(/\\n/g, '\n').trim();
        if (!copy[key]) throw new Error(`Missing publishing copy: ${key}`);
    }
    const own = require('./own_stream_clipper');
    const audience = metadata.source.xmlPath ? await own.parseDanmakuXml(metadata.source.xmlPath) : [];
    // Earlier topic manifests retained the reviewed audience rows without an XML path.
    // Keep their original IDs and timestamps; they can only support the new window if included.
    if (!metadata.source.xmlPath) {
        for (const row of metadata.editorial?.copyGrounding?.audience || []) {
            const index = /^D[1-9]\d*$/.test(row.id) ? Number(row.id.slice(1)) - 1 : -1;
            if (Number.isSafeInteger(index) && index >= 0 && Number.isFinite(row.time)) audience[index] = row;
        }
    }
    const cues = evidence.cues.filter(cue => cue.start >= window.start - 0.001 && cue.end <= window.end + 0.001);
    const danmakuIds = audience.flatMap((row, index) => row.time >= window.start && row.time <= window.end ? [`D${index + 1}`] : []);
    const grounding = linkClipEvidence({ ...copy, sourceKind, evidenceCueIds: cues.map(cue => cue.id), evidenceDanmakuIds: danmakuIds }, window, evidence, audience);
    if (grounding.issues.length && options.feedbackAuthorized !== true) throw new Error(`Public copy still lacks source support: ${grounding.issues.join('; ')}`);
    return { copy, grounding, sourceKind };
}

async function approveRenderedClip(metadataPath, options, config = require('./config-loader').getConfig()) {
    metadataPath = path.resolve(metadataPath);
    const before = fs.readFileSync(metadataPath, 'utf8');
    const saved = JSON.parse(before);
    const collab = saved.mode === 'cross_room_collab' || saved.type === 'cross_room_collab'
        ? require('./clipping/collab_review.ts') : null;
    const metadata = collab ? collab.collabMetadata(saved) : saved;
    if ((!collab && !RENDERED_CLIP_MODES.has(metadata.mode)) || metadata.selectionRejection) throw new Error('Only supported rendered clips can be approved here; rejected candidates must first be re-planned and rendered');
    if (!Number.isSafeInteger(options.id) || options.id < 1 || !String(options.reviewNote || '').trim()) throw new Error('Numeric ID and explicit human review note are required');
    const output = metadata.output || {};
    assertRenderedRevision(metadata);
    if (output.mediaError || !output.burnedSubtitles || !fs.statSync(output.mediaPath).size || !fs.statSync(output.srtPath).size) throw new Error('Complete burned video and subtitles are required; rerender failed media first');
    const window = metadata.window;
    if (!Number.isFinite(window?.start) || !Number.isFinite(window?.end) || window.start < 0 || window.end <= window.start) throw new Error('Invalid clip window');
    const snapshot = collab ? collab.collabSnapshot(metadata, fileDigest, sourceSnapshot, true) : sourceSnapshot(metadata);
    const evidence = collab ? buildSubtitleEvidence(topic.parseTopicSrt(output.srtPath).segments) : readRenderedSourceEvidence(metadata);
    const expected = collab ? null : sourceEvidenceHash(metadata);
    if (!expected && metadata.mode === 'local_review' && metadata.edlPath) {
        throw new Error('本地精切尚未绑定原字幕证据。请先用 prepareEditorialReview 核验导出清单与原片，再重试投稿。');
    }
    if (!collab && (!expected || expected !== evidence.sourceSha256)) throw new Error('Original subtitle evidence changed; re-plan/review against the current source first');
    const videoHash = fileDigest(output.mediaPath);
    const subtitleHash = fileDigest(output.srtPath);
    if (collab && (videoHash !== metadata.collab.sha256.media || subtitleHash !== metadata.collab.sha256.srt)) {
        throw new Error('多视角成片或字幕与导出版本不一致，请重新核验');
    }
    const reviewedEvidence = metadata.renderedSubtitles
        ? revisionEvidence(metadata, evidence) : evidence;
    const { copy, grounding, sourceKind } = await reviewCopy(metadata, options, reviewedEvidence);
    const own = require('./own_stream_clipper');
    const editorial = metadata.mode === 'local_review' && metadata.manualRevisionSource?.kind === 'verified_editorial'
        ? metadata.manualRevisionSource : null;
    if (editorial && (editorial.version !== 1 || editorial.video !== videoHash || editorial.subtitles !== subtitleHash
        || !isDeepStrictEqual(editorial.sourceSnapshot, snapshot) || editorial.sourceSha256 !== evidence.sourceSha256
        || !isDeepStrictEqual(editorial.editPlan, metadata.editPlan)
        || editorial.editPlan?.sourceWindow?.start !== window.start || editorial.editPlan?.sourceWindow?.end !== window.end)) {
        throw new Error('本地精切的原片、剪辑时间线或成片已变更，请重新核验导出证据');
    }
    const keepCover = collab ? metadata.copy.coverText === copy.coverText && !output.coverError
        : editorial && !metadata.coverSelection && editorial.coverText === copy.coverText && editorial.cover === fileDigest(output.coverPath);
    const coverKey = crypto.createHash('sha256').update(videoHash + copyDigest(copy)).digest('hex').slice(0, 16);
    const coverDirectory = path.join(path.dirname(metadataPath), 'reviewed_covers', `${options.id}-${coverKey}`);
    fs.mkdirSync(coverDirectory, { recursive: true });
    const cover = options.preparedCover || (keepCover && output.coverPath) || await topic.generateClipCover(output.mediaPath, own.buildCoverTitle(copy.title, copy.coverText), coverDirectory,
        { streamerName: metadata.streamerName, clipDuration: window.duration, manualSelection: metadata.coverSelection });
    if (!cover || !fs.statSync(cover).size) throw new Error('A valid cover is required before approval');
    const current = collab ? collab.collabSnapshot(metadata, fileDigest, sourceSnapshot, false) : sourceSnapshot(metadata);
    if (fs.readFileSync(metadataPath, 'utf8') !== before || !isDeepStrictEqual(current, snapshot)
        || fileDigest(output.mediaPath) !== videoHash || fileDigest(output.srtPath) !== subtitleHash) throw new Error('Source or metadata changed during review; no approval saved');
    const updated = { ...metadata, reviewIndex: options.reviewIndex || metadata.reviewIndex || window.index,
        publicCopyPending: false, uploadReady: true, grounding,
        ...(copy.tags ? { upload: { ...metadata.upload, tags: copy.tags } } : {}),
        copy: { ...metadata.copy, ...copy, description: metadata.mode === 'own_stream_fun_review'
            ? own.buildClipDescription({ streamerName: metadata.streamerName, streamTitle: metadata.streamTitle,
                recordedAt: metadata.recordedAt, start: window.start, end: window.end, description: copy.description,
                emotionEvidence: metadata.candidate?.emotionEvidence })
            : copy.description },
        output: { ...output, coverPath: cover, coverError: null } };
    updated.ownStreamHumanReview = { version: 1, status: 'approved', authority: 'human', clipId: options.id,
        ...(options.feedbackAuthorized === true ? { acceptanceMode: 'feedback', audioVisualReviewed: false } : {}),
        reviewedAt: new Date().toISOString(), note: options.reviewNote.trim(), sourceKind,
        source: snapshot, artifactWindow: { start: window.start, end: window.end },
        ...(editorial ? { verifiedEditPlan: editorial.editPlan } : {}),
        originalIssues: metadata.attributionReview?.issues || metadata.grounding?.issues || [], originalCopy: metadata.copy,
        previousReview: metadata.ownStreamHumanReview || null,
        digests: { video: videoHash, subtitles: subtitleHash, cover: fileDigest(cover), copy: copyDigest(updated.copy) } };
    writeJsonAtomic(metadataPath, updated);
    return { metadataPath, id: options.id, uploadAuthorized: false };
}

module.exports = { approveRenderedClip, sourceSnapshot, fileDigest, reviewCopy, publicDescription, assertRenderedRevision,
    RENDERED_CLIP_MODES, sourceEvidenceHash, readRenderedSourceEvidence };
if (require.main === module) {
    const { values } = parseArgs({ options: { metadata: { type: 'string' }, id: { type: 'string' },
        'review-index': { type: 'string' }, 'review-note': { type: 'string' }, title: { type: 'string' },
        description: { type: 'string' }, 'cover-text': { type: 'string' }, tags: { type: 'string' }, 'source-kind': { type: 'string' },
        'feedback-authorized': { type: 'boolean', default: false } } });
    approveRenderedClip(values.metadata, { id: Number(values.id), reviewIndex: Number(values['review-index']),
        reviewNote: values['review-note'], title: values.title, description: values.description,
        coverText: values['cover-text'], tags: values.tags, sourceKind: values['source-kind'], feedbackAuthorized: values['feedback-authorized'] })
        .then(result => console.log('REVIEW_RESULT: ' + JSON.stringify(result)))
        .catch(error => { console.error(error.message); process.exitCode = 1; });
}
