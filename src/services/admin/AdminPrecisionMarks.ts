import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ClipDetail, PrecisionState } from '../../core/admin/contracts';
import { subtitleRows } from '../../core/admin/subtitles';
import { assertCandidateProjection, handoffForCodex, type Metadata, type WebClip } from '../../workflows/clipping/richAssets';
import { AdminError, atomicJson, readJson } from './AdminFiles';

type Entry = { key: string; revision: string; markedAt: string; note: string };
type Preview = { key: string; revision: string; completedAt: string; file: string; size: number; mtime: number };
type Index = { version: 1; marks: Record<string, Entry>; previews?: Record<string, Preview>;
  links?: Record<string, { originals: number[]; media: string }> };
type Check = (file: string, extensions: string[]) => string;
const conflict = () => new AdminError('精切标记已变化，请刷新后再操作', 409);
const validId = (id: string) => /^[1-9]\d{0,8}$/u.test(id);
const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);
const recordingTypes = ['.mp4', '.webm', '.flv', '.mkv', '.ts'];
const captions = (srt: string) => subtitleRows(srt).map(row => ({ start: row.at, end: row.end, text: row.text }));

function invalidReason(clip: WebClip, meta: Metadata, detail: ClipDetail, check: Check, busy: boolean) {
  if (busy || detail.uploadJob || ['processing', 'cancelling', 'upload_queued'].includes(clip.status)) return '此片正在处理，请稍后再标记';
  if (detail.category !== 'clip' || detail.parts.length) return '仅支持单场普通成片或待核对候选';
  if (!detail.source.available) return '原录播暂不可用，请先恢复原片再标记精切';
  let handoff;
  try { handoff = handoffForCodex(detail.clip.id, clip, meta); }
  catch (error) { return (error as Error).message; }
  const { baseline, sourceWindow } = handoff;
  const candidate = baseline.kind === 'source_window';
  if (!candidate && !detail.media) return '普通成片暂不可用，请先恢复原片再标记精切';
  try {
    const media = check(baseline.mediaPath, candidate ? recordingTypes : ['.mp4', '.webm']);
    check(baseline.srtPath, ['.srt']);
    check(meta.source.srtPath, ['.srt']);
    if (candidate) {
      const stat = fs.statSync(media, { bigint: true }), bound = meta.preRenderSource;
      if (!stat.isFile() || !stat.size || (bound && (!same(bound.mediaPath, baseline.mediaPath)
        || !same(bound.srtPath, meta.source.srtPath) || bound.mediaBytes !== String(stat.size)
        || bound.mediaMtimeNs !== String(stat.mtimeNs)))) return '原录播与候选记录不一致，请核对来源';
      if (meta.source.xmlPath) check(meta.source.xmlPath, ['.xml']);
    }
  } catch { return candidate ? '请核对原录播、弹幕文件和候选字幕' : '请核对普通成片、原录播及对应字幕'; }
  if (candidate) {
    try { assertCandidateProjection(sourceWindow, captions(detail.subtitles), captions(detail.source.subtitles)); }
    catch (error) { return (error as Error).message; }
  }
  return undefined;
}

/** Only the local admin service writes this sidecar. No jobs, media or upload state are edited here. */
export class AdminPrecisionMarks {
  private readonly file: string;
  constructor(root: string) { this.file = path.join(root, 'data/runtime/admin/precision-marks.json'); }

  private read(): Index {
    try {
      const data = readJson(this.file, { version: 1, marks: {} });
      if (data?.version !== 1 || !data.marks || typeof data.marks !== 'object' || Array.isArray(data.marks)
        || !Object.entries<Entry>(data.marks).every(([id, m]) => validId(id) && typeof m?.key === 'string'
          && /^[a-f0-9-]{36}$/u.test(m.key) && typeof m.note === 'string' && m.note.length <= 500
          && /^[a-f0-9]{64}$/u.test(m.revision) && typeof m.markedAt === 'string' && Number.isFinite(Date.parse(m.markedAt)))) {
        throw new Error('Invalid marks');
      }
      if (data.previews !== undefined && (!data.previews || typeof data.previews !== 'object' || Array.isArray(data.previews)
        || !Object.entries<Preview>(data.previews).every(([id, p]) => validId(id) && /^[a-f0-9-]{36}$/u.test(p?.key)
          && /^[a-f0-9]{64}$/u.test(p.revision) && typeof p.file === 'string' && path.isAbsolute(p.file)
          && Number.isFinite(p.size) && p.size > 0 && Number.isFinite(p.mtime)
          && Number.isFinite(Date.parse(p.completedAt))))) throw new Error('Invalid previews');
      if (data.links !== undefined && (!data.links || typeof data.links !== 'object' || Array.isArray(data.links)
        || !Object.entries<NonNullable<Index['links']>[string]>(data.links).every(([id, link]) =>
          validId(id) && typeof link?.media === 'string' && path.isAbsolute(link.media) && Array.isArray(link.originals)
          && link.originals.every(n => Number.isInteger(n) && validId(String(n)) && String(n) !== id)))) throw new Error('Invalid edit links');
      return data;
    } catch { throw new AdminError('精切清单无法读取，请检查本机标记文件', 503); }
  }

  index() {
    const { marks, previews, links } = this.read();
    const ids = Object.keys(marks).sort((a, b) => marks[a].markedAt.localeCompare(marks[b].markedAt) || Number(a) - Number(b)).map(Number);
    return { ids, previews: new Set(Object.keys(previews || {}).map(Number)), links, files: previews,
      snapshot: ids.map(id => ({ id, key: marks[id].key })) };
  }

  /** Store only provenance, never cache the target's submission status here. */
  link(edited: string, originals: number[], media: string, remove: boolean) {
    const data = this.read();
    const links = data.links ??= {};
    const previous = links[edited];
    if (previous && !same(previous.media, media) && !remove) throw new AdminError('精切文件已变化，请核对旧关联', 409);
    const ids = new Set(previous?.originals);
    for (const id of originals) { if (remove) ids.delete(id); else ids.add(id); }
    if (!ids.size) delete links[edited];
    else links[edited] = { media: previous?.media || media, originals: [...ids] };
    atomicJson(this.file, data);
    return [...ids];
  }

  previewFile(id: string, key: unknown, check: Check): string {
    const preview = validId(id) && this.read().previews?.[id];
    if (!preview) throw new AdminError('精切样片不存在', 404);
    if (key !== preview.key || !available(preview, check)) throw new AdminError('精切样片已变化或不在原目录，请刷新核对', 409);
    return preview.file;
  }

  view(clip: WebClip, meta: Metadata, detail: ClipDetail, check: Check, busy: boolean): PrecisionState {
    const index = this.read(), entry = index.marks[detail.clip.id], preview = index.previews?.[detail.clip.id];
    const reason = invalidReason(clip, meta, detail, check, busy);
    return { eligible: !reason, reason,
      ...(!reason && !detail.media && { sourceWindow: { start: detail.source.start, end: detail.source.end } }),
      preview: preview && { key: preview.key, completedAt: preview.completedAt,
        available: available(preview, check), stale: preview.revision !== detail.revision },
      mark: entry ? { key: entry.key, note: entry.note, markedAt: entry.markedAt,
        stale: entry.revision !== detail.revision } : null };
  }

  assertAllowed(id: string, body: { action: string; enqueue?: boolean }): void {
    if ((['feedback-publish', 'enqueue'].includes(body.action) || body.action === 'correct' && body.enqueue === true)
      && validId(id) && this.read().previews?.[id]) throw new AdminError('此编号已有精切，请刷新核对精切稿，原片仅供对照', 409);
    if ((['feedback-publish', 'enqueue', 'precision', 'exclude'].includes(body.action)
      || body.action === 'correct' && body.enqueue === true) && validId(id) && this.read().marks[id]) {
      throw new AdminError('此片已标记精切，请先取消标记再操作普通版', 409);
    }
  }

  // No await between the optimistic key check and atomic replace. A re-mark always gets a fresh key.
  save(id: string, input: any, inspect: () => ClipDetail): PrecisionState {
    if (!validId(id) || typeof input?.marked !== 'boolean' || !Object.hasOwn(input, 'key')
      || Object.keys(input).some(k => !['marked', 'key', 'note', 'revision'].includes(k))
      || input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 500)) throw new AdminError('精切标记或备注无效');
    const index = this.read(), previous = index.marks[id];
    if ((previous?.key ?? null) !== input.key) throw conflict();
    if (!input.marked) {
      if (!previous) throw conflict();
      delete index.marks[id];
      atomicJson(this.file, index);
      return { eligible: false, mark: null };
    }
    const detail = inspect();
    if (input.revision !== detail.revision) throw new AdminError('视频已变化，请重新核对后再标记', 409);
    if (!detail.precision?.eligible) throw new AdminError(detail.precision?.reason || '此片暂不支持精切', 409);
    const entry = { key: randomUUID(), note: (input.note ?? previous?.note ?? '').trim(),
      markedAt: previous?.markedAt ?? new Date().toISOString(), revision: detail.revision };
    index.marks[id] = entry;
    atomicJson(this.file, index);
    return { eligible: true, sourceWindow: detail.precision.sourceWindow,
      mark: { key: entry.key, note: entry.note, markedAt: entry.markedAt, stale: false } };
  }

  complete(id: string, input: any, inspect: () => ClipDetail, checkPreview: (file: string) => string): void {
    if (!validId(id) || typeof input?.key !== 'string' || typeof input.preview !== 'string'
      || Object.keys(input).some(k => !['key', 'preview'].includes(k))) throw new AdminError('需要标记版本与独立样片');
    const index = this.read(), previous = index.marks[id];
    if (!previous || previous.key !== input.key) throw conflict();
    const current = inspect();
    if (!current.precision?.eligible || previous.revision !== current.revision) throw new AdminError('原片已变化或正在处理，保留精切标记', 409);
    const file = checkPreview(input.preview), stat = fs.statSync(file);
    index.previews ??= {};
    index.previews[id] = { key: randomUUID(), revision: previous.revision, completedAt: new Date().toISOString(),
      file, size: stat.size, mtime: stat.mtimeMs };
    delete index.marks[id];
    atomicJson(this.file, index);
  }
}

function available(preview: Preview, check: Check): boolean {
  try {
    const file = check(preview.file, ['.mp4', '.webm']);
    const stat = fs.statSync(file);
    return same(file, preview.file) && stat.isFile() && stat.size === preview.size && stat.mtimeMs === preview.mtime;
  } catch { return false; }
}

/** A Codex handoff must never consume its own baseline as the newly delivered preview. */
export function checkIndependentPreview(file: string, clip: WebClip, meta: Metadata, check: Check): string {
  const checked = check(file, ['.mp4', '.webm']);
  const preview = fs.statSync(checked, { bigint: true });
  const { baseline } = handoffForCodex(clip.id, clip, meta);
  const originals = new Set([baseline.mediaPath, meta.source.mediaPath]);
  if (clip.mediaPath) originals.add(clip.mediaPath);
  for (const rough of [meta.reviewPreview?.mediaPath, clip.reviewPreview?.mediaPath]) {
    if (rough && fs.existsSync(rough)) originals.add(rough);
  }
  if (!preview.isFile() || !preview.size || [...originals].some(original => {
    const stat = fs.statSync(check(original, recordingTypes), { bigint: true });
    return stat.dev === preview.dev && stat.ino === preview.ino;
  })) throw new AdminError('请指定单独导出的非空样片，保留普通成片和原录播', 409);
  return checked;
}
