export {};
const fs = require('fs'), os = require('os'), path = require('path');
const { renderPrecisionRevision } = require('./precision_revision');
const { fileDigest } = require('./source_snapshot');
const { buildSubtitleEvidence } = require('./subtitle_evidence');

test.each(['edited', 'rebuilt', 'local_rebuilt', 'retry_valid', 'retry_extra_issue', 'retry_uploaded', 'retry_digest', 'single_host', 'campaign', 'campaign_wrong_date', 'no_attribution_review', 'sound_override', 'invalid_sound_override', 'automatic_edited', 'automatic_tampered', 'automatic_copy_changed', 'automatic_missing_baseline', 'fallback', 'source_changed', 'stale_subtitles', 'pending', 'foreign_inset'])('precision revision %s preserves the published record and ordinary artifacts', async outcome => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-revision-'));
    const metadataPath = path.join(dir, 'original.json'), registryPath = path.join(dir, 'registry.json');
    const source = { mediaPath: path.join(dir, 'recording.mp4'), srtPath: path.join(dir, 'recording.srt') };
    const output = { metadataPath, mediaPath: path.join(dir, 'ordinary.mp4'), srtPath: path.join(dir, 'ordinary.srt'),
        coverPath: path.join(dir, 'ordinary.jpg'), burnedSubtitles: true };
    const sourceCues = [{ start: 101, end: 103, text: '看看这里' }];
    if (outcome === 'retry_valid') sourceCues.unshift({ start: 98, end: 99.9, text: '前文' });
    fs.writeFileSync(source.mediaPath, 'source video'); fs.writeFileSync(source.srtPath, 'source evidence');
    for (const file of [output.mediaPath, output.srtPath, output.coverPath]) fs.writeFileSync(file, 'original artifact');
    const original: any = { mode: 'own_stream_fun_review', roomId: 'room', uploadReady: true, source, output,
        window: { start: 100, end: 160, duration: 60, index: 1 }, copy: { title: '看看这里' },
        attributionReview: { sourceSha256: buildSubtitleEvidence(sourceCues).sourceSha256,
            artifactDigests: { video: fileDigest(output.mediaPath), subtitles: fileDigest(output.srtPath) } },
        creativeResult: { status: 'kept_original' } };
    if (outcome === 'no_attribution_review') delete original.attributionReview;
    if (outcome.startsWith('campaign')) original.recordedAt = outcome === 'campaign' ? '2026-10-23 14:02:55' : '1999-01-01 00:00:00';
    if (outcome.startsWith('automatic_')) {
        original.enhancement = { baseline: { ...output, copy: original.copy, window: original.window } };
        original.output = { ...output, mediaPath: path.join(dir, 'automatic.mp4'), srtPath: path.join(dir, 'automatic.srt'), coverPath: path.join(dir, 'automatic.jpg') };
        for (const file of [original.output.mediaPath, original.output.srtPath, original.output.coverPath]) fs.writeFileSync(file, 'reviewed precision artifact');
        original.qaResult = { status: 'passed', digests: await require('../workflow-runtime').loadWorkflow('clipping/enhancement').artifactDigests(original) };
        if (outcome === 'automatic_copy_changed') original.copy = { title: 'unaudited claim' };
        original.audioQa = { status: 'passed' };
        original.creativeResult = { status: 'edited' };
        original.creativePlan = { sourceId: await require('./creative_source_expansion').creativeSourceIdentity({ mediaPath: source.mediaPath }, source) };
        original.editPlan = { sourceWindow: { start: 100, end: 160 }, removed: [{ start: 120, end: 125 }] };
        const oldScratch = path.join(dir, 'temp', 'original-creative');
        fs.mkdirSync(oldScratch, { recursive: true });
        fs.writeFileSync(path.join(oldScratch, 'story-response.json'), JSON.stringify({ text: '{}' }));
        fs.writeFileSync(path.join(oldScratch, 'qa-response.json'), JSON.stringify({ text: '{"approved":true}' }));
        if (outcome === 'automatic_missing_baseline') delete original.enhancement.baseline;
    }
    const retry = outcome.startsWith('retry_');
    if (outcome === 'rebuilt' || outcome === 'local_rebuilt' || retry) {
        const { copyDigest } = require('./actor_review');
        original.attributionRequired = true;
        original.attributionReview = { ...original.attributionReview, version: 1, status: 'passed', start: 100, end: 160,
            proposedCopy: original.copy, copyDigest: copyDigest(original.copy), artifactCopyDigest: copyDigest(original.copy), issues: [] };
        original.renderedSubtitles = { version: 1, sourceSha256: buildSubtitleEvidence(sourceCues).sourceSha256,
            sourceSnapshot: require('./source_snapshot').sourceSnapshot(original), window: { start: 100, end: 160 }, review: { note: 'Rebuilt current baseline' } };
        original.publicationReview = { status: 'passed', issues: [], technical: { passed: true }, artifactWindow: { start: 100, end: 160 },
            checks: { content: true, attribution: true, subtitles: true, visuals: true, policy: true },
            ...await require('../workflow-runtime').loadWorkflow('clipping/publicationRuntime').publicationSnapshot(original) };
        if (outcome === 'local_rebuilt' || retry) {
            original.uploadReady = retry;
            if (retry) Object.assign(original, { status: 'success', uploadId: 17 });
            original.attributionReview.artifactWindow = { start: 100, end: 160 };
            original.attributionReview.artifactDigests = { video: fileDigest(output.mediaPath), subtitles: fileDigest(output.srtPath) };
            Object.assign(original.renderedSubtitles, { path: output.srtPath, sha256: fileDigest(output.srtPath),
                revision: 0, renderedRevision: 0, renderedSha256: fileDigest(output.srtPath) });
            original.publicationReview = { status: 'needs_review', issues: ['precision_not_completed'] };
            if (outcome === 'retry_extra_issue') original.publicationReview.issues.push('policy');
            if (outcome === 'retry_digest') original.attributionReview.artifactDigests.video = 'stale';
        }
    }
    if (outcome === 'single_host') {
        original.uploadReady = false;
        original.publicCopyPending = true;
        original.attributionRequired = true;
        original.copy = { title: '看看这里', description: '单人游戏', coverText: '找到LT' };
        original.attributionReview.status = 'needs_review';
        original.renderedSubtitles = { version: 1, sourceSha256: buildSubtitleEvidence(sourceCues).sourceSha256,
            sourceSnapshot: require('./source_snapshot').sourceSnapshot(original), window: { start: 100, end: 160 },
            path: output.srtPath, revision: 0, renderedRevision: 0, sha256: fileDigest(output.srtPath),
            renderedSha256: fileDigest(output.srtPath), review: { note: 'Source window checked' } };
        original.publicationReview = { status: 'needs_review', issues: ['attribution_not_passed', 'precision_not_completed'] };
    }
    fs.writeFileSync(metadataPath, JSON.stringify(original));
    const reviewPlanPath = path.join(dir, 'PLAN.json');
    fs.writeFileSync(reviewPlanPath, JSON.stringify({ clips: [outcome === 'rebuilt'
        ? { start: 1, end: 200, publicCopyPending: true } : { start: 100, end: 160 }] }));
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 17: { metadataPath, reviewPlanPath, reviewIndex: 1,
        pendingRebuild: outcome === 'pending', ...(retry ? { status: 'needs_review', mediaPath: output.mediaPath,
            automaticPublicationRequired: true, attributionStatus: 'passed', publicCopyPending: false,
            candidateSrtSha256: original.renderedSubtitles.sha256,
            uploadState: outcome === 'retry_uploaded' ? { bvid: 'BVfixture' } : undefined }
            : { status: 'uploaded', uploadState: { bvid: 'BVfixture' } }) } } }));
    const registryBefore = fs.readFileSync(registryPath, 'utf8'), before = fs.readFileSync(metadataPath, 'utf8');
    let resumeFrom, soundLevelOverridesPath;
    if (['sound_override', 'invalid_sound_override'].includes(outcome)) {
        resumeFrom = path.join(dir, 'previous');
        const scratch = path.join(resumeFrom, 'temp', 'clip-creative');
        fs.mkdirSync(scratch, { recursive: true });
        fs.writeFileSync(path.join(resumeFrom, 'original.json'), before);
        fs.writeFileSync(path.join(resumeFrom, 'clip.json'), JSON.stringify({ precisionRevision: { clipId: 17, sourceSnapshot: require('./source_snapshot').sourceSnapshot(original) } }));
        const priorPlanPath = path.join(scratch, 'creative-plan.json');
        fs.writeFileSync(priorPlanPath, JSON.stringify({ plan: { effects: [{ id: 'M1', sound: { id: 'pop', levelDb: -6 } }] } }));
        soundLevelOverridesPath = path.join(dir, 'sound-levels.json');
        fs.writeFileSync(soundLevelOverridesPath, JSON.stringify({ version: 1, clipId: 17,
            planSha256: outcome === 'invalid_sound_override' ? '0'.repeat(64) : fileDigest(priorPlanPath),
            sounds: [{ momentId: 'M1', levelDb: 0 }] }));
    }
    const enhance = jest.fn(async baseline => {
        expect(baseline.output.metadataPath).not.toBe(metadataPath);
        expect(baseline.output.mediaPath).toBe(output.mediaPath);
        expect(baseline.precisionExperiment.selected).toBe(true);
        expect(baseline.creativeResult).toBeUndefined();
        if (outcome === 'local_rebuilt') expect(baseline.uploadReady).toBe(true);
        if (outcome === 'source_changed') fs.appendFileSync(source.srtPath, 'modified');
        if (outcome === 'fallback') return { ...baseline, creativeResult: { status: 'kept_original', reason: 'invalid plan' } };
        const mediaPath = path.join(path.dirname(baseline.output.metadataPath), 'edited.mp4');
        fs.writeFileSync(mediaPath, 'new video');
        return { ...baseline, output: { ...baseline.output, mediaPath }, creativeResult: { status: 'edited' },
            creativePlan: { effects: [{ id: 'M1' }] }, qaResult: { status: 'passed' } };
    });
    const dependencies: any = { enhance, rootConfig: { ownStreamClips: { enhancements: { enabled: true,
        roomIds: ['room'], workflow: 'creative' } } }, topic: { parseTopicSrt: file => ({ segments: file === source.srtPath
        ? sourceCues : [{ start: 1, end: 3, text: '看看这里' }] }) } };
    if (outcome.startsWith('campaign')) {
        dependencies.rootConfig.ownStreamClips.enhancements.roomIds = ['daily'];
        dependencies.rootConfig.ownStreamClips.campaigns = [{ enabled: true, roomIds: ['room'],
            startsAt: '2000-01-01T00:00:00+08:00', endsAt: '2026-11-06T00:00:00+08:00', settings: {} }];
    }
    try {
        if (outcome === 'stale_subtitles') fs.appendFileSync(output.srtPath, 'unreviewed edit');
        if (outcome === 'automatic_tampered') fs.appendFileSync(original.output.mediaPath, 'modified');
        const insetPlanPath = outcome === 'foreign_inset' ? path.join(dir, 'inset.json') : undefined;
        if (insetPlanPath) fs.writeFileSync(insetPlanPath, JSON.stringify({ version: 1, clipId: 17,
            sourceMetadataSha256: '0'.repeat(64), timelineSha256: '1'.repeat(64), insets: [] }));
        const promise = renderPrecisionRevision({ id: 17, registryPath, note: '重做精切', insetPlanPath, resumeFrom, soundLevelOverridesPath, contentOnly: outcome === 'edited',
            localClipNote: outcome === 'local_rebuilt' ? '用户点名本地精切' : undefined,
            singleHostNote: outcome === 'single_host' ? '用户确认单人游戏直播，含NPC台词' : undefined,
            coverTextPosition: outcome === 'sound_override' ? 'bottom' : undefined }, dependencies);
        if (outcome === 'campaign_wrong_date') await expect(promise).rejects.toThrow('Creative enhancement is not enabled for this room');
        else if (retry && outcome !== 'retry_valid') await expect(promise).rejects.toThrow('current independent review');
        else if (['source_changed', 'stale_subtitles', 'pending', 'foreign_inset', 'invalid_sound_override', 'automatic_tampered', 'automatic_copy_changed', 'automatic_missing_baseline'].includes(outcome)) await expect(promise).rejects.toThrow(/changed|active|not bound|baseline/);
        else {
            const result = await promise;
            expect(result.status).toBe(['edited', 'single_host', 'campaign', 'no_attribution_review', 'sound_override', 'automatic_edited'].includes(outcome) ? 'pending_review' : 'failed');
            const saved = JSON.parse(fs.readFileSync(result.metadataPath, 'utf8'));
            if (outcome === 'rebuilt') expect(enhance.mock.calls[0][1].clip).toMatchObject({ start: 100, end: 160, title: original.copy.title });
            expect(saved.uploadReady).toBe(false); expect(saved.precisionRevision.uploadAuthorized).toBe(false);
            expect(saved.precisionRevision.clipId).toBe(17);
            if (retry) {
                expect(enhance).toHaveBeenCalledTimes(1);
                const { byId } = enhance.mock.calls[0][1].subtitleEvidence;
                expect(byId.get('G1').text).toBe('前文');
                expect(byId.get('G2')).toMatchObject({ text: '看看这里', originalGroupId: 'G1' });
                expect(saved.precisionRevision.automaticBaseline).toMatchObject({ reason: 'precision_not_completed' });
                expect(saved.precisionRevision.localClipBaseline).toBeUndefined();
                expect(saved.precisionRevision.attributionExemption).toBeUndefined();
            }
            if (outcome === 'edited') {
                expect(saved.precisionRevision).toMatchObject({ contentOnly: true, musicDisabled: true });
                expect(enhance.mock.calls[0][1].options.creativeContentOnly).toBe(true);
            }
            if (outcome === 'local_rebuilt') {
                expect(enhance).toHaveBeenCalledTimes(1);
                expect(saved.precisionRevision.localClipBaseline).toMatchObject({ note: '用户点名本地精切',
                    scope: 'local_precision_revision_only', audioVisualReviewed: false });
                expect(saved.precisionRevision.attributionExemption).toBeUndefined();
            }
            if (outcome === 'single_host') {
                expect(saved.attributionRequired).toBe(false);
                expect(saved.attributionReview).toBeUndefined();
                expect(saved.precisionRevision.attributionExemption).toMatchObject({ authority: 'user',
                    scope: 'local_precision_revision_only', uploadAuthorized: false, audioVisualReviewed: false });
                expect(enhance.mock.calls[0][1].clip.attributionRequired).toBe(false);
            }
            if (outcome === 'sound_override') {
                expect(enhance.mock.calls[0][1].options.creativeSoundLevelOverrides).toEqual([{ momentId: 'M1', levelDb: 0 }]);
                expect(enhance.mock.calls[0][1].options.creativeCoverTextPosition).toBe('bottom');
            }
            if (outcome === 'automatic_edited') {
                const resumed = enhance.mock.calls[0][1].options.creativeResumeDirectory;
                expect(fs.existsSync(path.join(resumed, 'temp', 'clip-creative', 'story-response.json'))).toBe(true);
                expect(fs.existsSync(path.join(resumed, 'temp', 'clip-creative', 'qa-response.json'))).toBe(false);
                expect(saved.precisionRevision.originalDigests.video).toBe(fileDigest(original.output.mediaPath));
                expect(saved.precisionRevision.baselineDigests.video).toBe(fileDigest(output.mediaPath));
            }
        }
        expect(fs.readFileSync(registryPath, 'utf8')).toBe(registryBefore);
        expect(fs.readFileSync(metadataPath, 'utf8')).toBe(before);
        expect(fs.readFileSync(output.mediaPath, 'utf8')).toBe('original artifact');
        expect(fs.existsSync(metadataPath + '.cut.lock')).toBe(false);
        if (['stale_subtitles', 'pending', 'foreign_inset', 'invalid_sound_override', 'automatic_tampered', 'automatic_copy_changed', 'automatic_missing_baseline'].includes(outcome)) expect(enhance).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each([{ insetPlanPath: 'inset.json' }, { chatInset: true }, { contextDanmakuAt: 10 }, { speedPlanPath: 'speed.json' }])(
    'content-only precision rejects conflicting overlays or speed options %j before reading artifacts', async extra => {
        await expect(renderPrecisionRevision({ id: 17, contentOnly: true, ...extra })).rejects.toThrow('Content-only precision cannot add');
    });

test('keyword topic precision accepts a manual-cut candidate without an own-stream plan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-topic-revision-'));
    const metadataPath = path.join(dir, 'original.json'), registryPath = path.join(dir, 'registry.json');
    const source = { mediaPath: path.join(dir, 'recording.mp4'), srtPath: path.join(dir, 'recording.srt') };
    const output = { metadataPath, mediaPath: path.join(dir, 'ordinary.mp4'), srtPath: path.join(dir, 'ordinary.srt'),
        coverPath: path.join(dir, 'ordinary.jpg'), burnedSubtitles: true };
    const sourceCues = [{ start: 101, end: 103, text: '歌曲引入' }];
    fs.writeFileSync(source.mediaPath, 'source video'); fs.writeFileSync(source.srtPath, 'source evidence');
    for (const file of [output.mediaPath, output.srtPath, output.coverPath]) fs.writeFileSync(file, 'ordinary artifact');
    const original: any = { mode: 'topic_candidate_manual_cut', publicationKind: 'keyword_topic', roomId: 'room',
        uploadReady: true, source, output, window: { index: 'E1-1', start: 100, end: 160, duration: 60 },
        copy: { title: '歌曲引入与岁己前辈', description: '完整话题', coverText: '岁己前辈？' } };
    fs.writeFileSync(metadataPath, JSON.stringify(original));
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 4100: { metadataPath, reviewIndex: 1, status: 'review' } } }));
    const registryBefore = fs.readFileSync(registryPath, 'utf8'), before = fs.readFileSync(metadataPath, 'utf8');
    const enhance = jest.fn(async baseline => {
        expect(baseline.output.metadataPath).not.toBe(metadataPath);
        expect(baseline.precisionExperiment.selected).toBe(true);
        expect(baseline.creativeResult).toBeUndefined();
        const mediaPath = path.join(path.dirname(baseline.output.metadataPath), 'edited.mp4');
        fs.writeFileSync(mediaPath, 'edited video');
        return { ...baseline, output: { ...baseline.output, mediaPath }, creativeResult: { status: 'edited' },
            creativePlan: { effects: [{ id: 'M1' }] }, qaResult: { status: 'passed' } };
    });
    const dependencies: any = { enhance, rootConfig: { ownStreamClips: { enhancements: { enabled: true,
        roomIds: ['live-room-id'], workflow: 'creative' } } }, topic: { getClipTopicsConfig: require('../topic_clipper').getClipTopicsConfig,
        parseTopicSrt: file => ({ segments: file === source.srtPath ? sourceCues : [{ start: 1, end: 3, text: '歌曲引入' }] }),
        parseDanmakuXml: async () => [] } };
    try {
        const result = await renderPrecisionRevision({ id: 4100, registryPath, note: '关键词候选也允许精切' }, dependencies);
        expect(result.status).toBe('pending_review');
        const saved = JSON.parse(fs.readFileSync(result.metadataPath, 'utf8'));
        expect(saved.precisionRevision.clipId).toBe(4100);
        expect(saved.precisionRevision.uploadAuthorized).toBe(false);
        expect(saved.uploadReady).toBe(false);
        expect(enhance.mock.calls[0][1].clip).toMatchObject({ start: 100, end: 160, title: original.copy.title });
        expect(fs.readFileSync(registryPath, 'utf8')).toBe(registryBefore);
        expect(fs.readFileSync(metadataPath, 'utf8')).toBe(before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('keyword topic precision honors feedback acceptance recorded on the rendered human review', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-topic-feedback-review-'));
    const metadataPath = path.join(dir, 'original.json'), registryPath = path.join(dir, 'registry.json');
    const source = { mediaPath: path.join(dir, 'recording.mp4'), srtPath: path.join(dir, 'recording.srt') };
    const output = { metadataPath, mediaPath: path.join(dir, 'ordinary.mp4'), srtPath: path.join(dir, 'ordinary.srt'),
        coverPath: path.join(dir, 'ordinary.jpg'), burnedSubtitles: true };
    const sourceCues = [{ start: 101, end: 103, text: '歌曲引入' }];
    fs.writeFileSync(source.mediaPath, 'source video'); fs.writeFileSync(source.srtPath, 'source evidence');
    for (const file of [output.mediaPath, output.srtPath, output.coverPath]) fs.writeFileSync(file, 'ordinary artifact');
    const snapshot = require('./source_snapshot').sourceSnapshot({ source, output });
    const original: any = { mode: 'topic_candidate_manual_cut', publicationKind: 'keyword_topic', roomId: 'room',
        uploadReady: true, source, output, window: { index: 'E1-1', start: 100, end: 160, duration: 60 },
        copy: { title: '歌曲引入与岁己前辈', description: '完整话题', coverText: '岁己前辈？' },
        ownStreamHumanReview: { version: 1, status: 'approved', authority: 'human', acceptanceMode: 'feedback',
            audioVisualReviewed: false },
        renderedSubtitles: { version: 1, sourceSha256: buildSubtitleEvidence(sourceCues).sourceSha256,
            sourceSnapshot: snapshot, window: { start: 100, end: 160 }, review: { note: '重渲以取得独立最终审核' } } };
    fs.writeFileSync(metadataPath, JSON.stringify(original));
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 4101: { metadataPath, reviewIndex: 1, status: 'review' } } }));
    const enhance = jest.fn(async baseline => {
        const mediaPath = path.join(path.dirname(baseline.output.metadataPath), 'edited.mp4');
        fs.writeFileSync(mediaPath, 'edited video');
        return { ...baseline, output: { ...baseline.output, mediaPath }, creativeResult: { status: 'edited' },
            creativePlan: { effects: [{ id: 'M1' }] }, qaResult: { status: 'passed' } };
    });
    const dependencies: any = { enhance, rootConfig: { ownStreamClips: { enhancements: { enabled: true,
        roomIds: ['live-room-id'], workflow: 'creative' } } }, topic: { getClipTopicsConfig: require('../topic_clipper').getClipTopicsConfig,
        parseTopicSrt: file => ({ segments: file === source.srtPath ? sourceCues : [{ start: 1, end: 3, text: '歌曲引入' }] }),
        parseDanmakuXml: async () => [] } };
    try {
        const result = await renderPrecisionRevision({ id: 4101, registryPath, note: '反馈记录在成片审核上' }, dependencies);
        expect(result.status).toBe('pending_review');
        expect(enhance).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(['keyword', 'manual'])('%s precision accepts a feedback-reviewed rebuilt baseline for local editing', async kind => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-topic-feedback-'));
    const metadataPath = path.join(dir, 'original.json'), registryPath = path.join(dir, 'registry.json');
    const source = { mediaPath: path.join(dir, 'recording.mp4'), srtPath: path.join(dir, 'recording.srt') };
    const output = { metadataPath, mediaPath: path.join(dir, 'ordinary.mp4'), srtPath: path.join(dir, 'ordinary.srt'),
        coverPath: path.join(dir, 'ordinary.jpg'), burnedSubtitles: true };
    const sourceCues = [{ start: 101, end: 103, text: '歌曲引入' }];
    fs.writeFileSync(source.mediaPath, 'source video'); fs.writeFileSync(source.srtPath, 'source evidence');
    for (const file of [output.mediaPath, output.srtPath, output.coverPath]) fs.writeFileSync(file, 'ordinary artifact');
    const snapshot = require('./source_snapshot').sourceSnapshot({ source, output });
    const original: any = { mode: 'topic_candidate_manual_cut', publicationKind: 'keyword_topic', roomId: 'room',
        uploadReady: true, source, output, window: { index: 'E1-1', start: 100, end: 160, duration: 60 },
        copy: { title: '歌曲引入与岁己前辈', description: '完整话题', coverText: '岁己前辈？' },
        renderedSubtitles: { version: 1, sourceSha256: buildSubtitleEvidence(sourceCues).sourceSha256,
            sourceSnapshot: snapshot, window: { start: 100, end: 160 },
            review: { note: '用户反馈接受当前底版', acceptanceMode: 'feedback' } } };
    if (kind === 'manual') {
        original.mode = 'manual_clip_queue'; delete original.publicationKind;
        original.attributionRequired = true;
        original.attributionReview = { start: 90, end: 170, claims: [{ cueIds: ['G1'] }] };
        Object.assign(original.renderedSubtitles, { path: output.srtPath, sha256: fileDigest(output.srtPath),
            renderedSha256: fileDigest(output.srtPath), revision: 0, renderedRevision: 0 });
    }
    fs.writeFileSync(metadataPath, JSON.stringify(original));
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 4100: { metadataPath, reviewIndex: 1, status: 'review' } } }));
    const enhance = jest.fn(async baseline => {
        expect(baseline.output.metadataPath).not.toBe(metadataPath);
        expect(baseline.precisionExperiment.selected).toBe(true);
        const mediaPath = path.join(path.dirname(baseline.output.metadataPath), 'edited.mp4');
        fs.writeFileSync(mediaPath, 'edited video');
        return { ...baseline, output: { ...baseline.output, mediaPath }, creativeResult: { status: 'edited' },
            creativePlan: { effects: [{ id: 'M1' }] }, qaResult: { status: 'passed' } };
    });
    const dependencies: any = { enhance, rootConfig: { ownStreamClips: { enhancements: { enabled: true,
        roomIds: ['live-room-id'], workflow: 'creative' } } }, topic: { getClipTopicsConfig: require('../topic_clipper').getClipTopicsConfig,
        parseTopicSrt: file => ({ segments: file === source.srtPath ? sourceCues : [{ start: 1, end: 3, text: '歌曲引入' }] }),
        parseDanmakuXml: async () => [] } };
    try {
        const result = await renderPrecisionRevision({ id: 4100, registryPath, note: '反馈底版直接制作本地精切',
            localClipNote: kind === 'manual' ? '用户点名本片精切' : undefined }, dependencies);
        expect(result.status).toBe('pending_review');
        expect(enhance.mock.calls[0][1].clip).toMatchObject({ start: 100, end: 160, title: original.copy.title });
        if (kind === 'manual') {
            expect(enhance.mock.calls[0][1].clip.attributionRequired).toBe(false);
            expect(enhance.mock.calls[0][1].clip.attributionReview).toBeUndefined();
            expect(enhance.mock.calls[0][0].precisionRevision.attributionExemption.previousReview).toEqual(original.attributionReview);
        }
        expect(fs.readFileSync(registryPath, 'utf8')).toContain('"status":"review"');
        expect(fs.readFileSync(metadataPath, 'utf8')).toBe(JSON.stringify(original));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
