import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { ClipDetail, ClipSummary } from '../../core/admin/contracts';
import { peerMatchPriority } from '../../core/admin/peerSupportSummary';
import { AdminError, atomicJson, digest, readJson, readText, redact } from './AdminFiles';
import { sourceWindowSubtitles, subtitleRows, timeSeconds, formatSubtitleTime } from '../../core/admin/subtitles';
import { keywordTriggers, keywordTriggerSummary } from '../../core/admin/keywordTriggers';
import { collectClipIntentSignals, clipIntentForWindow, clipIntentReasons, ClipIntent } from '../../core/clipping/ClipIntent';
import { uploadQueueStatus } from './AdminUploadStatus';
import { readUploadTelemetry } from './AdminUploadTelemetry';
import { saveSongReview, songReviewTarget } from './AdminSongReview';
import { AdminPrecisionMarks, checkIndependentPreview } from './AdminPrecisionMarks';
import { precisionEdits } from './AdminPrecisionLinks';

export type AssetKind = 'media' | 'preview' | 'cover' | 'subtitles' | 'preview-subtitles' | 'media-subtitles' | 'source';

function sourceBroadcast(metadata: { streamTitle?: unknown; recordedAt?: unknown }): ClipDetail['sourceBroadcast'] {
  const title = typeof metadata.streamTitle === 'string' ? metadata.streamTitle.trim().replace(/_merged(?:_best_effort)?$/u, '') : '';
  const recordedAt = typeof metadata.recordedAt === 'string' ? metadata.recordedAt.trim() : '';
  return title || recordedAt ? { title: title || undefined, recordedAt: recordedAt || undefined } : undefined;
}

export class AdminClipStore {
  readonly precision: AdminPrecisionMarks;
  constructor(private readonly root: string, private readonly allowedRoots: () => string[]) {
    this.precision = new AdminPrecisionMarks(root);
  }
  records(): Record<string, any> { return readJson(path.join(this.root, 'data/runtime/clip_upload_registry.json'), { clips: {} }).clips; }
  record(id: string, records = this.records()): any {
    if (!/^[1-9]\d{0,8}$/u.test(id)) throw new AdminError('视频 ID 无效');
    const clip = records[id];
    if (!clip) throw new AdminError('视频不存在', 404);
    return clip;
  }
  summary(clip: any): ClipSummary {
    return {
      id: Number(clip.id), title: `${clip.prefix || ''}${clip.title || ''}`, status: clip.status || 'review',
      roomId: String(clip.roomId || ''), streamerName: clip.streamerName || '', start: String(clip.start || ''),
      duration: String(clip.duration || ''), pendingCut: !!clip.pendingCut,
      issues: [...(clip.reviewIssues || []).map((issue: string) => {
        if (issue === 'clip public copy is pending; generate and review publishing copy before upload') return '投稿文案待生成或核对，请在投稿前确认';
        if (issue === 'selection_rejected:topic_boundary_incomplete') return '自动选材未通过：话题开头或结尾可能不完整，请预览原片核对范围';
        if (issue === 'subtitle_revision_needs_render') return '字幕修改后需要重新制作成片';
        return issue;
      }), ...(clip.failureReason ? [String(clip.failureReason).split('\n').filter(Boolean).slice(-1).join('').slice(0, 500)] : [])], updatedAt: clip.updatedAt || clip.createdAt || ''
    };
  }
  list(query: { search?: string; status?: string; room?: string; page?: string; feedbackStatus?: string; precision?: string }, feedbackStatusFor?: (id: string) => string | undefined): any {
    const records = this.records();
    const index = this.precision.index(), edits = precisionEdits(records, index);
    const { ids: precisionIds, previews } = index, marked = new Set(precisionIds);
    const all = Object.values(records).map(clip => this.summary(clip));
    const counts: Record<string, number> = {};
    for (const clip of all) counts[clip.status] = (counts[clip.status] || 0) + 1;
    const feedbackStatuses = new Map(all.map(clip => [String(clip.id), feedbackStatusFor?.(String(clip.id))]));
    const feedbackCounts: Record<string, number> = { none: 0 };
    for (const status of feedbackStatuses.values()) feedbackCounts[status || 'none'] = (feedbackCounts[status || 'none'] || 0) + 1;
    const matchesPrecision = (id: number) => query.precision === 'preview' ? previews.has(id)
      : query.precision === 'marked' ? marked.has(id) : query.precision === 'unmarked' ? !marked.has(id) : true;
    const filtered = all.filter(clip => matchesPrecision(clip.id) &&
      (!query.status || clip.status === query.status) && (!query.room || clip.roomId === query.room) &&
      (!query.feedbackStatus || (query.feedbackStatus === 'none' ? !feedbackStatuses.get(String(clip.id)) : feedbackStatuses.get(String(clip.id)) === query.feedbackStatus)) &&
      (!query.search || `${clip.id} ${clip.title} ${clip.streamerName}`.toLowerCase().includes(query.search.toLowerCase()))).sort((a, b) => b.id - a.id);
    const page = Math.max(1, Math.min(10000, Number(query.page) || 1));
    return { clips: filtered.slice((page - 1) * 40, page * 40).map(summary => {
      const badge = { ...(marked.has(summary.id) && { precisionMarked: true }), ...(previews.has(summary.id) && { precisionPreview: true }),
        ...(edits.has(summary.id) && { precisionEdits: edits.get(summary.id) }) };
      // Only load evidence for the visible page, never every recording in the registry.
      try { const clip = records[String(summary.id)]; return { ...this.presentation(clip, this.metadata(clip)), ...badge,
        ...(feedbackStatuses.get(String(summary.id)) ? { feedbackStatus: feedbackStatuses.get(String(summary.id)) } : {}) }; }
      catch { return { ...summary, ...badge }; }
    }), total: filtered.length, page, counts, feedbackCounts, precisionIds, precisionPreviewCount: previews.size,
      rooms: [...new Set(all.map(clip => clip.roomId).filter(Boolean))] };
  }
  private checkedPath(file: unknown): string | undefined {
    if (typeof file !== 'string' || !file || !fs.existsSync(file)) return undefined;
    const real = fs.realpathSync(file);
    const allowed = this.allowedRoots().some(root => {
      if (!fs.existsSync(root)) return false;
      const relative = path.relative(fs.realpathSync(root), real);
      return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    });
    if (!allowed) throw new AdminError('素材不在配置的录播目录内', 403);
    return real;
  }
  metadata(clip: any): any {
    const file = this.checkedPath(clip.metadataPath);
    return file ? readJson(file) : {};
  }
  private songReview(clip: any, metadata: any, part: number) {
    if (metadata.kind !== 'songs') return undefined;
    const file = this.checkedPath(clip.metadataPath);
    return file ? songReviewTarget(file, metadata, part, candidate => this.checkedPath(candidate)) : undefined;
  }
  updateSongReview(id: string, input: any): void {
    if (!Number.isInteger(input?.part) || input.part < 1) throw new AdminError('分 P 编号无效');
    const clip = this.record(id);
    const target = this.songReview(clip, this.metadata(clip), input.part);
    if (!target) throw new AdminError('无法定位当前分 P 对应的歌单记录', 409);
    saveSongReview(target, input);
  }
  sourceWindow(clip: any, metadata: any): { start: number; end: number } | undefined {
    const start = timeSeconds(metadata.window?.start ?? clip.start);
    const end = timeSeconds(metadata.window?.end) ?? (start === undefined ? undefined : start + (timeSeconds(clip.duration) || 0));
    return start !== undefined && end !== undefined && end > start ? { start, end } : undefined;
  }
  private sourceSubtitles(clip: any, metadata: any, context = 0): string {
    const recalled = context > 0 ? metadata.reviewPresentation?.window : undefined;
    const window = this.sourceWindow(clip, metadata) || (Number.isFinite(recalled?.start)
      && Number.isFinite(recalled?.end) && recalled.start >= 0 && recalled.end > recalled.start ? recalled : undefined);
    const file = this.checkedPath(metadata.source?.srtPath || clip.sourceSrtPath);
    return window && file && path.extname(file).toLowerCase() === '.srt'
      ? sourceWindowSubtitles(readText(file), Math.max(0, window.start - context), window.end + context) : '';
  }
  private presentation(clip: any, metadata: any, triggers = keywordTriggers(metadata, this.sourceWindow(clip, metadata))): ClipSummary {
    const summary = this.summary(clip);
    if (triggers) summary.keywordTriggerSummary = keywordTriggerSummary(triggers);
    if (!['uploaded', 'queued', 'uploading', 'cancelled'].includes(clip.status)) {
      if (metadata.editorialStyle?.status === 'kept_original') summary.issues.push('精切未完成，普通版可预览并人工选择投稿');
      if (metadata.publication?.selected === false || metadata.curation && metadata.curation.status !== 'original') {
        summary.issues.push(`候补，可人工选择投稿：${metadata.curation?.reason || metadata.publication?.reason || '未自动入选'}`);
      }
    }
    if (metadata.ownStreamHumanReview?.status !== 'approved' && !['uploaded', 'queued', 'uploading', 'cancelled'].includes(clip.status)) {
      summary.issues = [...clipIntentReasons(this.intent(clip, metadata)), ...summary.issues];
    }
    if (clip.publicCopyPending || !clip.title || /^(?:待复核候选|被剔除候选|初选话题)\s*[\d?]+$/u.test(clip.title)) {
      summary.reviewTitle = String(metadata.reviewPresentation?.title || '').trim();
      const file = this.resolveAsset(clip, metadata, 'subtitles');
      const text = file ? readText(file, 2 * 1024 * 1024) : this.sourceSubtitles(clip, metadata);
      summary.subtitleExcerpt = subtitleRows(text).map(row => row.text).join(' ').replace(/\s+/gu, ' ').slice(0, 240)
        || (metadata.reviewPresentation?.recallSubtitles || metadata.grounding?.subtitles || []).map((cue: any) => cue.text || '').join(' ').slice(0, 240);
    }
    return summary;
  }
  private intent(clip: any, metadata: any): ClipIntent | undefined {
    if (metadata.clipIntent?.signals?.length) return metadata.clipIntent;
    if (['stream_activity_submission', 'stream_game_submission'].includes(metadata.type) || metadata.output?.parts?.length) return undefined;
    const window = this.sourceWindow(clip, metadata);
    if (!window) return undefined;
    const rows = subtitleRows(this.sourceSubtitles(clip, metadata, 30)).map(row => ({ ...row, start: row.at }));
    return clipIntentForWindow(collectClipIntentSignals(rows, []), window);
  }
  asset(id: string, kind: AssetKind, part = 1): string | undefined {
    const clip = this.record(id), metadata = this.metadata(clip);
    return this.resolveAsset(clip, metadata, kind, part);
  }
  /** The composed clock and its bound transcript are independent of the player's optional CC track. */
  collabOutput(clip: any, metadata: any) {
    if (metadata.mode !== 'cross_room_collab' && metadata.type !== 'cross_room_collab') return undefined;
    const bound = metadata.collab?.burnedSubtitles, output = metadata.output || {};
    const draft = metadata.candidateSubtitles;
    if (metadata.type !== 'cross_room_collab' || metadata.mode !== metadata.type || metadata.source?.multiSource !== true
        || bound?.mode !== 'burned' || !Number.isFinite(metadata.duration) || metadata.duration <= 0
        || metadata.selectionRejection || metadata.rebuildRequired || clip.pendingRebuild || clip.pendingCut
        || output.mediaError || !output.mediaPath || !bound.path || !bound.sha256
        || metadata.collab.sha256?.srt !== bound.sha256
        || draft && (draft.sha256 !== bound.sha256 || draft.path !== bound.path)
        || output.srtPath && output.srtPath !== bound.path) {
      throw new AdminError('多视角成片与烧录字幕未绑定或存在待制作修订，请核对剪辑版本');
    }
    const mediaPath = this.checkedInput(output.mediaPath, ['.mp4', '.mkv', '.webm']);
    const srtPath = this.checkedInput(bound.path, ['.srt']);
    const size = fs.statSync(srtPath).size;
    if (this.resolveAsset(clip, metadata, 'media') !== mediaPath || this.resolveAsset(clip, metadata, 'subtitles') !== srtPath
        || !size || size > 2 * 1024 * 1024 || createHash('sha256').update(fs.readFileSync(srtPath)).digest('hex') !== bound.sha256) {
      throw new AdminError('多视角成片或烧录字幕已变更，请核对剪辑版本');
    }
    return { mediaPath, srtPath, start: 0, end: metadata.duration };
  }
  private resolveAsset(clip: any, metadata: any, kind: AssetKind, part = 1): string | undefined {
    if (kind === 'media-subtitles' && metadata.mode === 'cross_room_collab' && metadata.collab?.burnedSubtitles?.mode === 'burned') return undefined;
    const parts = metadata.output?.parts || clip.parts || [];
    if (!Number.isInteger(part) || part < 1 || part > Math.max(1, parts.length)) throw new AdminError('分 P 编号无效');
    const files = {
      source: metadata.source?.mediaPath || clip.sourceMediaPath,
      media: parts[part - 1]?.mediaPath || clip.mediaPath || metadata.output?.mediaPath,
      preview: metadata.reviewPreview?.mediaPath || clip.reviewPreview?.mediaPath,
      cover: clip.coverPath || metadata.output?.coverPath,
      subtitles: metadata.renderedSubtitles?.path || metadata.candidateSubtitles?.path || clip.candidateSrtPath || clip.srtPath || metadata.output?.srtPath,
      'media-subtitles': parts.length ? parts[part - 1]?.srtPath : metadata.output?.srtPath || clip.srtPath,
      'preview-subtitles': metadata.reviewPreview?.srtPath || clip.reviewPreview?.srtPath
    };
    const file = this.checkedPath(files[kind]);
    const allowed = { source: ['.flv', '.mp4', '.mkv', '.ts', '.webm'], media: ['.mp4', '.webm'], preview: ['.mp4', '.webm'], cover: ['.jpg', '.jpeg', '.png', '.webp'], subtitles: ['.srt'], 'preview-subtitles': ['.srt'], 'media-subtitles': ['.srt'] };
    if (file && !allowed[kind].includes(path.extname(file).toLowerCase())) throw new AdminError('素材类型无效');
    return file;
  }
  detail(id: string, part = 1, review?: { busy: boolean }): ClipDetail {
    const records = this.records(), clip = this.record(id, records), metadata = this.metadata(clip);
    if (review && String(clip.id) !== id) throw new AdminError('Web 编号与登记记录不一致', 409);
    const subtitlesPath = this.resolveAsset(clip, metadata, 'subtitles'), previewPath = this.resolveAsset(clip, metadata, 'preview-subtitles');
    const subtitles = subtitlesPath ? readText(subtitlesPath, 2 * 1024 * 1024) : '';
    const previewSubtitles = previewPath ? readText(previewPath, 2 * 1024 * 1024) : '';
    const copy = { ...metadata.upload, ...metadata.candidate, ...metadata.copy };
    const commentSuggestions = Array.isArray(clip.commentSuggestions)
      ? clip.commentSuggestions
      : Array.isArray(copy.commentSuggestions) ? copy.commentSuggestions : [];
    const parts = metadata.output?.parts || clip.parts || [];
    const partSubtitlesPath = this.resolveAsset(clip, metadata, 'media-subtitles', part);
    const partSubtitles = partSubtitlesPath ? readText(partSubtitlesPath, 2 * 1024 * 1024) : '';
    const window = this.sourceWindow(clip, metadata);
    const triggers = keywordTriggers(metadata, window);
    const source = { available: !!window && !!this.resolveAsset(clip, metadata, 'source'), start: window?.start || 0, end: window?.end || 0,
      subtitles: this.sourceSubtitles(clip, metadata) };
    const subtitleFingerprints = [metadata.output?.srtPath, clip.srtPath, ...parts.map((next: any) => next.srtPath)].filter(Boolean)
      .map(file => { const checked = this.checkedPath(file); return { file, digest: checked ? digest(readText(checked, 2 * 1024 * 1024)) : undefined }; });
    // Source-only marks also depend on the uncut context and audience sidecars.
    const contextFiles = clip.status === 'needs_review' && !clip.mediaPath && !metadata.output?.mediaPath
      ? [metadata.source?.srtPath, metadata.source?.xmlPath] : [];
    const fingerprints = [clip.mediaPath, metadata.output?.mediaPath, clip.coverPath, metadata.source?.mediaPath || clip.sourceMediaPath,
      ...contextFiles, ...parts.map((part: any) => part.mediaPath)]
      .filter(Boolean).map(file => { const checked = this.checkedPath(file); const stat = checked ? fs.statSync(checked) : undefined; return { file, size: stat?.size, mtime: stat?.mtimeMs }; });
    // Batch registration refreshes every sibling's timestamp, even when its evidence is unchanged.
    const revisionClip = { ...clip };
    delete revisionClip.updatedAt;
    const detail: ClipDetail = {
      clip: this.presentation(clip, metadata, triggers), keywordTriggers: triggers,
      revision: digest(JSON.stringify({ clip: revisionClip, metadata, subtitles, source, fingerprints, subtitleFingerprints })),
      sourceBroadcast: sourceBroadcast(metadata),
      uploadJob: this.activeUploadJob(id),
      mediaRevision: digest(JSON.stringify({ media: fingerprints.filter(entry => [clip.mediaPath, metadata.output?.mediaPath,
        ...parts.map((part: any) => part.mediaPath)].includes(entry.file)), subtitleFingerprints })),
      sourceRevision: digest(JSON.stringify({ source, media: fingerprints.filter(entry => entry.file === (metadata.source?.mediaPath || clip.sourceMediaPath)) })),
      title: clip.title || copy.title || '', description: clip.description || copy.description || '', coverText: copy.coverText || metadata.clip?.coverText || '',
      coverSelection: metadata.coverSelection,
      tags: Array.isArray(clip.tags) ? clip.tags : Array.isArray(copy.tags) ? copy.tags
        : Array.isArray(metadata.upload?.tags) ? metadata.upload.tags : [], subtitles, previewSubtitles, partSubtitles, source,
      commentSuggestions: commentSuggestions
        .filter((item: any) => item && typeof item === 'object' && String(item.content || '').trim())
        .map((item: any) => ({ timestamp: String(item.timestamp || '').trim(), content: String(item.content).trim(), ...(item.sourceCueId ? { sourceCueId: String(item.sourceCueId) } : {}) })),
      pendingRebuild: !!(clip.pendingRebuild || metadata.rebuildRequired), mediaSubtitles: !!this.resolveAsset(clip, metadata, 'media-subtitles'),
      category: metadata.type === 'stream_activity_submission' ? 'activity' : metadata.type === 'stream_game_submission' ? 'game' : 'clip',
      songReview: this.songReview(clip, metadata, part)?.review,
      parts: parts.map((part: any) => ({ title: part.title || '', duration: part.duration || part.actualDuration || 0, subtitles: !!part.srtPath })),
      media: !!this.resolveAsset(clip, metadata, 'media'), preview: !!this.resolveAsset(clip, metadata, 'preview'), cover: !!this.resolveAsset(clip, metadata, 'cover'),
      evidence: redact({ speakerCues: (metadata.window?.contextSegments || []).filter((cue: any) =>
        window && cue.start >= window.start - .001 && cue.end <= window.end + .001).map((cue: any) => ({
          start: cue.start, end: cue.end, text: cue.text, speakerEvidence: cue.speakerEvidence ? {
            status: cue.speakerEvidence.status, label: cue.speakerEvidence.label, identityVerified: cue.speakerEvidence.identityVerified
          } : undefined })), aiReview: metadata.aiReview, attributionReview: metadata.attributionReview, grounding: metadata.grounding,
        publicationReview: metadata.publicationReview, publication: metadata.publication, curation: metadata.curation,
        editorialStyle: metadata.editorialStyle, creativeResult: metadata.creativeResult,
        clipIntent: this.intent(clip, metadata), candidate: metadata.candidate, subtitleProofreading: metadata.subtitleProofreading,
        humanReview: metadata.humanReview, corrections: metadata.candidateSubtitles?.corrections || metadata.renderedSubtitles?.corrections,
        reviewPreview: metadata.reviewPreview, editorial: metadata.editorial, diagnostics: clip.failureReason,
        activityReview: metadata.activityReview, gameReview: metadata.gameReview, source: metadata.source, kind: metadata.kind, parts,
        preUploadPeerCoverage: this.preUploadPeerCoverage(String(clip.id)),
        peerCoverageOverride: this.latestPeerCoverageOverride(String(clip.id)) })
    };
    if (review) {
      detail.precision = this.precision.view(clip, metadata, detail, this.checkedInput.bind(this), review.busy);
      const edits = precisionEdits(records, this.precision.index()).get(clip.id);
      if (edits) detail.clip.precisionEdits = edits;
    }
    return detail;
  }
  checkPrecisionPreview(id: string, file: string): string {
    const clip = this.record(id);
    return checkIndependentPreview(file, clip, this.metadata(clip), this.checkedInput.bind(this));
  }
  feedbackDetail(id: string): ClipDetail {
    const detail = this.detail(id), clip = this.record(id), metadata = this.metadata(clip);
    detail.source.subtitles = this.sourceSubtitles(clip, metadata, 180);
    detail.evidence.sourceKind = metadata.renderedSubtitles?.review?.sourceKind || metadata.grounding?.sourceKind
      || metadata.editorial?.copyGrounding?.sourceKind;
    detail.evidence.selectionRejection = metadata.selectionRejection;
    detail.evidence.recallWindow = metadata.reviewPresentation?.window;
    detail.evidence.candidateRecovery = metadata.candidateRecovery ? {
      status: metadata.candidateRecovery.status, error: metadata.candidateRecovery.error } : undefined;
    if (detail.category === 'activity') {
      const transcript = this.checkedPath(metadata.transcript?.path || metadata.source?.srtPath);
      const rows = transcript && path.extname(transcript).toLowerCase() === '.srt'
        ? subtitleRows(readText(transcript)).map((row, index) => ({ ...row, index: index + 1 })) : [];
      // Multipart activities may be hours apart; the enclosing window includes unrelated stream text.
      detail.source.subtitles = rows.filter(row => (metadata.activities || []).some((event: any) =>
        row.end > event.start - 180 && row.at < event.end + 180))
        .map(row => `${row.id}\n${row.time} --> ${formatSubtitleTime(row.end)}\n${row.text}\n`).join('\n');
      detail.evidence.activities = (metadata.activities || []).map((event: any) => ({ id: event.id, kind: event.kind,
        name: event.name, start: event.start, end: event.end, reviewIssues: event.reviewIssues,
        verification: { decision: event.verification?.decision, reason: event.verification?.reason,
          hasNativeListening: !!event.verification?.nativeListening } }));
      detail.evidence.existingActivityTitles = (metadata.presentation?.titleEvidence?.items || []).map((item: any) => ({
        activityId: item.activityId, name: item.name, sourceAlias: item.sourceAlias,
        segmentIndices: (item.segments || []).map((row: any) => row.index), note: item.note,
        transcriptSha256: item.transcriptSha256 }));
      detail.evidence.titleContext = rows.filter(row => (metadata.activities || []).some((event: any) => row.end >= event.start - 300 && row.at <= event.end + 60));
    }
    return detail;
  }
  preUploadPeerCoverage(id: string): any {
    const value = readJson(path.join(this.root, 'data/runtime/admin/peer-coverage', `${id}.json`), null);
    return value && typeof value === 'object' ? value : undefined;
  }
  /** Append-only audit trail for a human deciding to publish despite pending peer-coverage evidence. */
  recordPeerCoverageOverride(id: string, record: { status: string; reason: string; note: string; bvids?: string[]; checkpoint?: string }): any {
    const saved = { at: new Date().toISOString(), id, status: record.status, reason: record.reason.slice(0, 500),
      checkpoint: record.checkpoint, note: record.note.slice(0, 1000), bvids: (record.bvids || []).slice(0, 10) };
    const directory = path.join(this.root, 'data/runtime/admin');
    fs.mkdirSync(directory, { recursive: true });
    fs.appendFileSync(path.join(directory, 'peer-coverage-overrides.jsonl'), JSON.stringify(saved) + '\n');
    return saved;
  }
  latestPeerCoverageOverride(id: string): any {
    const file = path.join(this.root, 'data/runtime/admin/peer-coverage-overrides.jsonl');
    if (!fs.existsSync(file)) return undefined;
    const lines = readText(file, 4 * 1024 * 1024).split(/\r?\n/u).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index--) {
      try {
        const row = JSON.parse(lines[index]);
        if (row && String(row.id) === id) return row;
      } catch { /* skip malformed audit rows */ }
    }
    return undefined;
  }
  peerCoverageHistory(limit = 80): { items: any[]; total: number } {
    const directory = path.join(this.root, 'data/runtime/peer_coverage/pre-upload');
    if (!fs.existsSync(directory)) return { items: [], total: 0 };
    const files = fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => {
        const file = path.join(directory, entry.name);
        try { return { file, value: readJson(file, null), mtime: fs.statSync(file).mtimeMs }; }
        catch { return { file, value: null, mtime: 0 }; }
      });
    const compactMatch = (match: any) => match && typeof match === 'object' ? {
      bvid: typeof match.bvid === 'string' ? match.bvid : undefined,
      title: typeof match.title === 'string' ? match.title.slice(0, 200) : '',
      url: typeof match.url === 'string' ? match.url : undefined,
      status: typeof match.status === 'string' ? match.status : 'needs_review',
      reason: typeof match.reason === 'string' ? match.reason.slice(0, 500) : undefined,
      publishedAt: Number.isFinite(Number(match.publishedAt)) ? Number(match.publishedAt) : undefined
    } : undefined;
    const items: any[] = [];
    for (const entry of files) {
      const evidence = entry.value;
      if (!evidence || !Array.isArray(evidence.decisions)) continue;
      const candidates = Array.isArray(evidence.candidates) ? evidence.candidates : [];
      for (const decision of evidence.decisions) {
        if (!decision || typeof decision !== 'object') continue;
        const id = String(decision.candidateId || candidates.find((candidate: any) => String(candidate?.id) === String(decision.candidateId))?.id || '');
        if (!/^[1-9]\d{0,8}$/u.test(id)) continue;
        const candidate = candidates.find((value: any) => String(value?.id) === id) || {};
        const saved = this.preUploadPeerCoverage(id);
        const selected = saved?.evidencePath === entry.file ? saved : undefined;
        const source = selected?.decision || decision;
        const matches = Array.isArray(source.matches) ? source.matches.map(compactMatch).filter(Boolean)
          .sort((a: any, b: any) => peerMatchPriority(a) - peerMatchPriority(b)) : [];
        const searches = Array.isArray(source.searches) ? source.searches.map((search: any) => ({
          query: typeof search?.query === 'string' ? search.query.slice(0, 80) : '',
          bvids: Array.isArray(search?.bvids) ? search.bvids.filter((bvid: any) => typeof bvid === 'string').slice(0, 100) : [],
          previousBvids: Array.isArray(search?.previousBvids) ? search.previousBvids.filter((bvid: any) =>
            typeof bvid === 'string' && /^BV[a-zA-Z0-9]{10}$/u.test(bvid)).slice(0, 5) : [],
          results: Array.isArray(search?.results) ? search.results.map(compactMatch).filter(Boolean) : []
        })).filter((search: any) => search.query) : [];
        items.push({
          id, checkedAt: typeof evidence.checkedAt === 'string' ? evidence.checkedAt : new Date(entry.mtime || 0).toISOString(),
          status: selected?.status || source.status || 'needs_review',
          checkpoint: evidence.checkpoint || 'upload', support: source.support,
          reason: String(selected?.reason || source.reason || '未记录原因').slice(0, 500),
          cached: evidence.cached === true || (!evidence.checkpoint && !!selected?.cached),
          searchIndexCheckedAt: evidence.searchIndexCheckedAt || selected?.searchIndexCheckedAt,
          title: typeof candidate.title === 'string' ? candidate.title.slice(0, 240) : '',
          host: typeof candidate.host === 'string' ? candidate.host.slice(0, 80) : '',
          sourceWindow: Number.isFinite(Number(candidate.start)) && Number.isFinite(Number(candidate.end))
            ? { start: Number(candidate.start), end: Number(candidate.end) } : undefined,
          searches, matches,
          matchCount: matches.length,
          searchCount: searches.length,
          evidenceSha256: evidence.evidenceSha256 || selected?.evidenceSha256
        });
      }
    }
    items.sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)) || 80);
    return { items: items.slice(0, bounded), total: items.length };
  }
  savePreUploadPeerCoverage(id: string, value: unknown): void {
    atomicJson(path.join(this.root, 'data/runtime/admin/peer-coverage', `${id}.json`), value);
  }
  feedbackSourceSubtitles(id: string, start: number, end: number): string {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 900) {
      throw new AdminError('原片上下文需指定有效起止秒数，每次最多 15 分钟');
    }
    const clip = this.record(id), metadata = this.metadata(clip);
    const file = this.checkedPath(metadata.source?.srtPath || clip.sourceSrtPath);
    if (!file || path.extname(file).toLowerCase() !== '.srt') throw new AdminError('原片字幕不可用');
    return sourceWindowSubtitles(readText(file), start, end);
  }
  feedbackTitleInput(id: string, items: unknown[]): string {
    const data = { items }, file = path.join(this.root, 'data/runtime/admin/feedback-inputs', `${id}-${digest(JSON.stringify(data))}.json`);
    atomicJson(file, data); return file;
  }
  hasActiveUpload(id: string): boolean {
    return !!this.activeUploadJob(id);
  }
  private activeUploadJob(id: string): ClipDetail['uploadJob'] {
    const queue = readJson(path.join(this.root, 'data/runtime/clip_upload_queue.json'), { jobs: [] });
    // `blocked` is the upload worker's terminal retry-limit state. It must stay
    // visible in the queue history, but it no longer owns the clip: the operator
    // needs to be able to fix the metadata and submit a fresh manual attempt.
    const job = queue.jobs.find((job: any) => ['pending', 'queued', 'retry_wait', 'running', 'uploading', 'processing'].includes(job.status)
      && job.clipIds?.includes(Number(id)) && !job.cancellationAcknowledgedIds?.includes(Number(id)));
    return job ? { id: job.id, cancelling: !!job.cancellationRequests?.[id], submissionStarted: !!job.submissionStartedClipIds?.includes(Number(id)) } : undefined;
  }
  uploadJob(id: string): any {
    const queue = readJson(path.join(this.root, 'data/runtime/clip_upload_queue.json'), { jobs: [] });
    const job = queue.jobs.find((job: any) => job.id === id);
    if (!job) throw new AdminError('队列任务不存在', 404);
    return job;
  }
  uploadStatus() {
    const now = Date.now();
    return uploadQueueStatus(readJson(path.join(this.root, 'data/runtime/clip_upload_queue.json'), { jobs: [] }), this.records(), now,
      readUploadTelemetry(path.join(this.root, 'data/runtime/clip_upload_pacing.sqlite3'), now));
  }
  queues(): any {
    const uploads = readJson(path.join(this.root, 'data/runtime/clip_upload_queue.json'), { jobs: [] });
    const manual = readJson(path.join(this.root, 'data/runtime/manual_clip_queue.json'), { tasks: [] });
    return redact({ uploads: uploads.jobs.slice(-200).reverse(), manual: manual.tasks.slice(-200).reverse(),
      accountRollingUploadGuard: uploads.accountRollingUploadGuard, submissionRateLimit: uploads.submissionRateLimit });
  }
  checkedInput(file: string, extensions: string[]): string {
    const checked = this.checkedPath(file);
    if (!checked || !extensions.includes(path.extname(checked).toLowerCase())) throw new AdminError('源文件不存在或格式不支持');
    return checked;
  }
  manualRecord(id: string): any {
    if (!/^mcq-\d+$/u.test(id)) throw new AdminError('手工任务 ID 无效');
    const task = readJson(path.join(this.root, 'data/runtime/manual_clip_queue.json'), { tasks: [] }).tasks.find((item: any) => item.id === id);
    if (!task) throw new AdminError('手工任务不存在', 404);
    return task;
  }
  manualDetail(id: string): any {
    const task = this.manualRecord(id), media = this.checkedPath(task.outputVideo), cover = this.checkedPath(task.coverPath);
    return { task, media: !!media, cover: !!cover, revision: digest(JSON.stringify({ task, size: media ? fs.statSync(media).size : 0, mtime: media ? fs.statSync(media).mtimeMs : 0 })) };
  }
  manualAsset(id: string, kind: string): string | undefined {
    const task = this.manualRecord(id);
    return this.checkedInput(kind === 'cover' ? task.coverPath : task.outputVideo, kind === 'cover' ? ['.jpg', '.png', '.webp'] : ['.mp4']);
  }
}
