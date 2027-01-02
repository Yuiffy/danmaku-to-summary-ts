import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { ClipDetail, PrecisionDelivery } from '../../core/admin/contracts';
import type { AdminClipStore } from './AdminClipStore';
import type { AdminJobs } from './AdminJobs';
import { AdminError, digest, readText } from './AdminFiles';

const same = (a: unknown, b: string) => typeof a === 'string' && path.isAbsolute(a) && path.resolve(a) === path.resolve(b);
const unavailable = (reason: string) => new AdminError(reason, 409);
const locked = new Set(['uploaded', 'queued', 'uploading', 'processing', 'upload_queued', 'cancelling', 'cancelled', 'excluded']);
const text = (s: unknown, max: number) => typeof s === 'string' && s.trim() && !s.includes('\0') && s.length <= max;
const busy = (entry: any) => entry && (locked.has(entry.status) || entry.uploadState?.bvid || entry.editorialExclusion
  || entry.pendingCut || entry.pendingRebuild);

/** Only a delivered master with its own single-source review package is publishable.
 * No recursive scans, filename guesses for the movie, or browser-supplied paths.
 * The registration and approval CLIs check the full video hash off the request thread. */
export function readDelivery(clips: AdminClipStore, original: ClipDetail) {
  const id = String(original.clip.id), state = original.precision, preview = state?.preview;
  if (!preview?.available) throw unavailable('精切文件不可用，请重新核对');
  const media = clips.precision.previewFile(id, preview.key, clips.checkedInput.bind(clips));
  const root = path.dirname(media);
  const inside = (name: string, ext: string) => {
    if (typeof name !== 'string' || !name) throw unavailable('精切缺少完整的交付文件');
    const file = clips.checkedInput(path.resolve(root, name), [ext]);
    const rel = path.relative(root, file);
    if (!rel || path.isAbsolute(rel) || rel.startsWith('..')) throw unavailable('精切文件必须位于同一交付目录');
    return file;
  };
  const metadata = inside('upload.json', '.json'), m = JSON.parse(readText(metadata));
  const records = clips.records(), parent = clips.record(id, records);
  const source = clips.metadata(parent).source;
  if (m.mode !== 'local_review' || !same(m.output?.mediaPath, media) || !same(m.output?.metadataPath, metadata)
    || m.output?.burnedSubtitles !== true || !source?.mediaPath || !same(m.source?.mediaPath, source.mediaPath)
    || !source.srtPath || !same(m.source?.srtPath, source.srtPath) || ((source.xmlPath || m.source.xmlPath) && !same(m.source.xmlPath, source.xmlPath))
    || String(m.upload?.roomId || m.roomId) !== String(original.clip.roomId) || m.output?.parts || m.source?.inputs) {
    throw unavailable('样片与高清成片、录播来源或投稿资料不一致');
  }
  const checksums = readText(inside('SHA256SUMS.txt', '.txt'), 1024 * 1024);
  const hashes = new Map(checksums.trim().split(/\r?\n/u).map(line => [line.slice(66), line.slice(0, 64)]));
  const hash = (file: string) => hashes.get(path.relative(root, file).split(path.sep).join('/'));
  const small = (file: string) => {
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size || stat.size > 8 * 1024 * 1024) throw unavailable('精切交付文件大小异常');
    const bytes = fs.readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== hash(file)) throw unavailable('交付后字幕、封面或工程已变化');
    return bytes;
  };
  const movieHash = hash(media);
  const edit = JSON.parse(small(inside('edit.json', '.json')).toString());
  if (!movieHash || !/^[a-f0-9]{64}$/u.test(movieHash) || edit.ordinaryId !== original.clip.id || !m.edlPath?.endsWith('.edl.json')) {
    throw unavailable('精切工程未绑定当前原片和高清文件');
  }
  const edl = inside(m.edlPath, '.json');
  const timeline = JSON.parse(small(edl).toString());
  const receipt = JSON.parse(small(inside(edl.replace(/\.edl\.json$/u, '.verification.json'), '.json')).toString());
  const cover = inside(m.output.coverPath, '.jpg'), srt = inside(m.output.srtPath, '.srt');
  small(cover);
  const subtitles = small(srt).toString().replace(/^\uFEFF/u, '');
  if (receipt.fullDecode !== 'passed' || receipt.issues?.length || !Number.isFinite(receipt.duration) || receipt.duration <= 0
    || !same(timeline.source, source.mediaPath) || !subtitles.trim()) throw unavailable('精切时间线或质检结果不完整');
  const { title, description, coverText, tags } = m.copy || {};
  if (!text(title, 300) || !text(description, 10000) || !text(coverText, 300) || !Array.isArray(tags) || !tags.length
    || tags.length > 10 || tags.some(t => !text(t, 100))) throw unavailable('精切文案或标签不完整');
  const matches = Object.values(records).filter(r => same(r.metadataPath, metadata) || same(r.mediaPath, media));
  const target = matches[0], targetId = target && String(target.id);
  if (matches.length > 1 || target && (targetId === id || records[targetId] !== target || !same(target.metadataPath, metadata)
    || !same(target.mediaPath, media) || m.manualRevisionSource?.kind !== 'verified_editorial'
    || m.manualRevisionSource?.video !== movieHash || m.manualRevisionSource?.cover !== hash(cover)
    || m.manualRevisionSource?.subtitles !== hash(srt))) throw unavailable('精切登记与交付文件不一致，请核对关联稿');
  // Registry combines the room prefix and the title at upload. Studio drafts often include both.
  const prefix = typeof m.upload?.prefix === 'string' ? m.upload.prefix : '';
  const reviewTitle = (prefix && title.startsWith(prefix) ? title.slice(prefix.length) : title).trim();
  if (!reviewTitle) throw unavailable('精切缺少投稿标题');
  const copy = { title: prefix + reviewTitle, description, coverText, tags };
  const stamp = digest(JSON.stringify({ key: preview.key, checksums, copy, upload: m.upload, media, cover, srt, edl, source: m.source }));
  const delivery: PrecisionDelivery = { stamp, ...copy, duration: receipt.duration, subtitles,
    ...(target && { registeredId: target.id, status: target.status, peerCoverage: clips.preUploadPeerCoverage(targetId) }) };
  if (!target && (m.ownStreamHumanReview || m.uploadReady || m.publicationApproved || m.status && m.status !== 'pending_review')) {
    delivery.blocked = '已有审核记录但未找到对应精切登记，请先核对投稿历史';
  } else if (preview.stale) delivery.blocked = '原片版本已变化，请重新核对精切';
  else if (state?.mark) delivery.blocked = '已重新标记，等待新版精切';
  else if (original.clip.precisionEdits?.some(edit => edit.bvid)) delivery.blocked = '关联精切已投稿';
  else if (busy(parent) || original.uploadJob || !state?.eligible) delivery.blocked = state?.reason || '原片正在处理、已投稿或不可用';
  else if (busy(target) || target && (clips.hasActiveUpload(targetId) || clips.precision.index().ids.includes(Number(targetId)))) {
    delivery.blocked = '精切稿已有任务、已投稿或不可用';
  }
  return { delivery, metadata, media, cover, reviewTitle };
}

export function describeDelivery(clips: AdminClipStore, jobs: AdminJobs, original: ClipDetail) {
  const state = original.precision, preview = state?.preview;
  if (!state || !preview) return original;
  const job = jobs.latest('precision-publish', String(original.clip.id));
  if (job?.edits?.key === preview.key) state.publicationJob = {
    id: job.id, status: job.status, phase: job.phase, updatedAt: job.updatedAt,
    ...(['failed', 'interrupted'].includes(job.status) && { failure: job.output.trim().split('\n').pop()?.slice(-350) })
  };
  try {
    state.delivery = readDelivery(clips, original).delivery;
  } catch (err) {
    state.deliveryIssue = err instanceof AdminError && err.status === 409 ? err.message : '仅可预览，未找到匹配的高清精切投稿资料';
  }
  return original;
}
