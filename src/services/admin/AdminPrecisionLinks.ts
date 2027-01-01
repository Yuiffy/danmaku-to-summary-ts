import * as path from 'node:path';
import type { ClipSummary } from '../../core/admin/contracts';
import { AdminError } from './AdminFiles';
import type { AdminPrecisionMarks } from './AdminPrecisionMarks';

type Registry = Record<string, any>;
type MarkIndex = ReturnType<AdminPrecisionMarks['index']>;
type Edit = NonNullable<ClipSummary['precisionEdits']>[number];
const validId = (id: unknown): id is number => Number.isSafeInteger(id) && /^[1-9]\d{0,8}$/u.test(String(id));
const fileKey = (file: unknown) => typeof file === 'string' && path.isAbsolute(file) ? path.normalize(file) : '';

/** No metadata scans or title/time overlap guesses. A delivered master may be
 * registered later, so resolve its exact path against the current registry. */
export function precisionEdits(records: Registry, index: MarkIndex) {
  const byOriginal = new Map<number, Edit[]>();
  const previews = new Map<string, number[]>();
  for (const [id, preview] of Object.entries(index.files || {})) {
    const file = fileKey(preview.file);
    if (file) previews.set(file, [...(previews.get(file) || []), Number(id)]);
  }
  for (const [key, record] of Object.entries(records)) {
    if (!record || record.status === 'cancelled' || !validId(record.id) || String(record.id) !== key) continue;
    const link = index.links?.[key];
    if (!link && !previews.size) continue;
    const media = fileKey(record.mediaPath);
    if (!media) continue;
    const originals = new Set(previews.get(media));
    if (link && media === fileKey(link.media)) for (const id of link.originals) originals.add(id);
    if (!originals.size) continue;
    const receipt = record.uploadState;
    const submitted = record.status === 'uploaded' && typeof receipt?.bvid === 'string'
      && /^BV[A-Za-z0-9]{10}$/u.test(receipt.bvid)
      && (!receipt.mediaPath || fileKey(receipt.mediaPath) === media);
    const edit: Edit = { id: record.id, title: String(record.prefix || '') + String(record.title || ''),
      ...(submitted && { bvid: receipt.bvid }) };
    for (const id of originals) {
      if (id !== edit.id && records[id]) byOriginal.set(id, [edit, ...(byOriginal.get(id) || [])]);
    }
  }
  return byOriginal;
}

/** A history correction can only select registered IDs. It cannot submit media,
 * clear marks, set a BV number or make an assertion about moderation. */
export function linkPrecisionEdit(marks: AdminPrecisionMarks, records: Registry, input: any, metadata: (clip: any) => any) {
  const { originals, edited, remove } = input || {};
  if (!Array.isArray(originals) || !originals.length || originals.length > 100 || !originals.every(validId)
    || !validId(edited) || originals.includes(edited) || new Set(originals).size !== originals.length
    || typeof remove !== 'boolean' || Object.keys(input).some(k => !['originals', 'edited', 'remove'].includes(k))) {
    throw new AdminError('请指定互不重复的原片和精切编号');
  }
  const target = records[edited];
  if (!target || originals.some((id: number) => !records[id])) throw new AdminError('原片或精切编号不存在', 404);
  if (!remove) {
    const data = metadata(target);
    const media = fileKey(target.mediaPath);
    if (!media || media !== fileKey(data.output?.mediaPath) || target.status === 'cancelled'
      || !['local_review', 'cross_room_collab'].includes(data.mode)) throw new AdminError('请指定已登记的独立精切成片', 409);
    const sources = new Set((data.source?.inputs || [data.source]).map((s: any) => fileKey(s?.mediaPath)).filter(Boolean));
    for (const id of originals) {
      const parent = records[id];
      const source = fileKey(parent.sourceMediaPath) || fileKey(metadata(parent).source?.mediaPath);
      if (!source || !sources.has(source) || fileKey(parent.mediaPath) === media) {
        throw new AdminError('精切与原片 #' + id + ' 的录播来源不匹配或文件相同', 409);
      }
    }
  }
  return { edited, originals: marks.link(String(edited), originals, target.mediaPath, remove), uploadAuthorized: false };
}
