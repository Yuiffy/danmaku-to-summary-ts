import * as fs from 'fs';
import * as path from 'path';
import { SongReview, SongReviewReason, songReviewReasons } from '../../core/admin/songReview';
import { AdminError, atomicJson, digest, readJson } from './AdminFiles';

type Range = Pick<SongReview, 'activityId' | 'start' | 'end'>;
type Exclusion = Range & { reasons: SongReviewReason[]; reviewedAt: string };
interface ReviewFile { version: 1; sessionId: string; exclusions: Exclusion[] }

const sameRange = (a: Range, b: Range) => a.activityId === b.activityId && a.start === b.start && a.end === b.end;
const recordingName = (file: unknown) => typeof file === 'string' ? file.split(/[\\/]/u).at(-1) : undefined;

export function songReviewTarget(file: string, metadata: any, part: number, checkedPath: (file: string) => string | undefined) {
  if (metadata.type !== 'stream_activity_submission' || metadata.kind !== 'songs') return undefined;
  const id = metadata.output?.parts?.[part - 1]?.activityId;
  const event = metadata.activities?.find((activity: any) => activity.id === id && activity.kind === 'song');
  if (typeof id !== 'string' || !event || !Number.isFinite(event.start) || !Number.isFinite(event.end)) return undefined;
  let directory = path.dirname(file);
  while (path.basename(path.dirname(directory)) !== 'stream_activity_clips') {
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  const songFile = checkedPath(path.join(directory, 'SONGS.json'));
  if (!songFile) return undefined;
  const record = readJson(songFile);
  const range: Range = { activityId: id, start: event.start, end: event.end };
  const source = recordingName(metadata.source?.mediaPath);
  if (record.type !== 'sui_stream_song_record' || typeof record.sessionId !== 'string' || !record.sessionId
    || !source || source !== recordingName(record.source?.mediaPath)
    || !Array.isArray(record.songs) || !record.songs.some((song: Range) => sameRange(song, range))) return undefined;
  const reviewFile = path.join(directory, 'SONG_REVIEW.json');
  if (fs.existsSync(reviewFile)) checkedPath(reviewFile);
  const data: ReviewFile = readJson(reviewFile, { version: 1, sessionId: record.sessionId, exclusions: [] });
  if (data.version !== 1 || data.sessionId !== record.sessionId || !Array.isArray(data.exclusions)) {
    throw new AdminError('歌单审核记录与当前录播不匹配', 409);
  }
  const exclusion = data.exclusions.find(item => sameRange(item, range));
  const revision = digest(JSON.stringify({ sessionId: record.sessionId, range, planSignature: metadata.planSignature, exclusion }));
  const review: SongReview = { ...range, revision, excluded: !!exclusion, reasons: exclusion?.reasons || [] };
  return { reviewFile, review, data };
}

export function saveSongReview(target: NonNullable<ReturnType<typeof songReviewTarget>>, input: any): void {
  const { review, reviewFile, data } = target;
  if (input?.revision !== review.revision) throw new AdminError('歌切或审核内容已变化，请刷新后再操作', 409);
  const reasons: unknown = input.reasons ?? [];
  if (typeof input.excluded !== 'boolean' || !Array.isArray(reasons)
    || reasons.length > Object.keys(songReviewReasons).length
    || reasons.some(reason => typeof reason !== 'string' || !Object.hasOwn(songReviewReasons, reason))) throw new AdminError('歌单审核选项无效');
  const exclusions = data.exclusions.filter(item => !sameRange(item, review));
  if (input.excluded) exclusions.push({ activityId: review.activityId, start: review.start, end: review.end,
    reasons: [...new Set<SongReviewReason>(reasons)], reviewedAt: new Date().toISOString() });
  if (input.excluded || review.excluded) atomicJson(reviewFile, { ...data, exclusions });
}
