import { promises as fs } from 'fs';
import * as path from 'path';
import { fragmentSeconds } from './RecordingFragments';
import { digest, recordingFolderDate, within } from './SubtitleCorpus';

export const dayMs = 86400000;
export const localDate = (ms: number) => new Date(ms + 28800000).toISOString().slice(0, 10);

export function mediaStart(name: string, room: string): number | undefined {
  const compact = /^(?:(?:录制|褰曞埗|record)-(\d+)-|fileE?_(\d+)[^_]*_)?(\d{8})-(\d{6})-(?:(\d{3})-)?/u.exec(name.replace(/^fileE[0-9A-F]+?(?=20\d{6}-)/u, ''));
  if (compact && (compact[1] || compact[2]) && (compact[1] || compact[2]) !== room) return;
  const old = /^(\d{4}_\d\d_\d\d)_(\d\d_\d\d_\d\d)_/u.exec(name);
  if (!compact && !old) return;
  const date = old ? old[1].replaceAll('_', '-') : compact![3].replace(/(....)(..)(..)/u, '$1-$2-$3');
  const time = old ? old[2].replaceAll('_', ':') : compact![4].replace(/(..)(..)(..)/u, '$1:$2:$3');
  const start = Date.parse(date + 'T' + time + '.' + (compact?.[5] || '000') + '+08:00');
  if (Number.isFinite(start) && localDate(start) === date) return start;
  return undefined;
}

type Reader = (offset: number, length: number) => Promise<Buffer>;
/** Skip mdat by box size, even for >4 GiB recordings. Never decode media. */
async function mp4Seconds(read: Reader, size: number) {
  let offset = 0;
  for (let i = 0; i < 24 && offset + 8 <= size; i++) {
    const box = await read(offset, 64);
    const extended = box.readUInt32BE() === 1;
    const length = extended ? Number(box.readBigUInt64BE(8)) : box.readUInt32BE();
    const header = extended ? 16 : 8;
    if (length < header || length > size - offset) break;
    if (box.toString('ascii', 4, 8) === 'moov' && box.toString('ascii', header + 4, header + 8) === 'mvhd') {
      const version = box[header + 8];
      const scale = header + (version === 1 ? 28 : 20);
      if (version > 1) return;
      const ticks = version ? Number(box.readBigUInt64BE(scale + 4)) : box.readUInt32BE(scale + 4);
      if (!ticks) return fragmentSeconds(read, size, offset + header, length - header);
      return ticks / box.readUInt32BE(scale);
    }
    offset += length;
  }
  return undefined;
}

async function duration(file: string, size: number, read: Reader) {
  if (/\.json$/iu.test(file)) {
    if (size > 8 * 1024 * 1024) return;
    return JSON.parse((await read(0, size)).toString().replace(/^\uFEFF/u, '')).mediaDurationSeconds as number;
  }
  if (/\.mp4$/iu.test(file)) return mp4Seconds(read, size);
  const head = await read(0, 4096);
  if (head.toString('ascii', 0, 3) !== 'FLV') return;
  const key = head.indexOf('\x00\x08duration\x00');
  if (key >= 0 && head.readDoubleBE(key + 11) > 0) return head.readDoubleBE(key + 11);
  // Unfinalized FLV. Require a complete audio/video tag and its matching PreviousTagSize.
  const tail = await read(Math.max(0, size - 65536), 65536);
  for (let end = tail.length - 4; end >= 11; end--) {
    const length = tail.readUInt32BE(end), start = end - length;
    if (length > 11 && start >= 0 && (tail[start] === 8 || tail[start] === 9) &&
        tail.readUIntBE(start + 1, 3) === length - 11 && tail.readUIntBE(start + 8, 3) === 0) {
      return (tail.readUIntBE(start + 4, 3) + tail[start + 7] * 16777216) / 1000;
    }
  }
  return undefined;
}

const hourMs = 3600000;
type Replay = { earliest: number; seconds: number };

/** Hour-only platform replays can contribute a duration, never a fabricated wall-clock start. */
function replayHour(name: string, date: string) {
  const match = /^【直播回放】.+ (20\d\d)年(\d\d)月(\d\d)日([01]?\d|2[0-3])点场\.mp4$/u.exec(name);
  if (!match || match.slice(1, 4).join('-') !== date) return;
  return Date.parse(date + 'T00:00:00+08:00') + Number(match[4]) * hourMs;
}

function disjointReplays(replays: Replay[], result: MediaCoverage, from: number, until: number) {
  if (!replays.length || result.truncated) return;
  // The entire possible window must fall within one day and be disjoint from every other recording.
  const windows = replays.map(({ earliest, seconds }) => ({ start: earliest, end: earliest + hourMs + seconds * 1000, seconds }));
  const spans = [...windows, ...result.intervals.map(([start, end]) => ({ start, end, seconds: 0 }))];
  spans.sort((a, b) => a.start - b.start);
  let latest = -Infinity;
  for (const [i, { start, end, seconds }] of spans.entries()) {
    if (seconds) {
      if (start >= from && end <= until && localDate(start) === localDate(end - 1) &&
          latest <= start && (spans[i + 1]?.start ?? Infinity) >= end) {
        (result.dayOnly ??= []).push({ date: localDate(start), seconds });
      } else result.skipped++;
    }
    latest = Math.max(latest, end);
  }
}

export interface MediaCoverage {
  dayOnly?: { date: string; seconds: number }[];
  intervals: [number, number][]; skipped: number; offline: number; truncated: boolean;
  limit?: 'deadline' | 'entries' | 'bytes'; cacheHits?: number;
}
interface MediaReadOptions {
  durations?: ReadonlyMap<string, number>;
  onDuration?: (key: string, seconds: number) => void;
  timeoutMs?: number;
}
const fingerprint = (file: string, stat: import('fs').Stats) =>
  digest(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs]));
const validDuration = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 86400;

export async function readMedia(roots: string[], room: string, from: number, until: number, signal: AbortSignal,
  options: MediaReadOptions = {}): Promise<MediaCoverage> {
  const result: MediaCoverage = { intervals: [], skipped: 0, offline: 0, truncated: false };
  let cacheHits = 0;
  const candidates: { file: string; root: string; start: number; hourOnly?: boolean }[] = [];
  const replays: Replay[] = [];
  let entries = 0, bytes = 0;
  // Cold multi-year reads can touch several disks. Keep the short query budget for small ranges.
  const timeout = until - from > 366 * dayMs ? 36000 : until - from > 183 * dayMs ? 24000 : 12000;
  const deadline = Date.now() + (options.timeoutMs ?? timeout);
  const stop = () => {
    signal.throwIfAborted();
    result.limit ??= Date.now() >= deadline ? 'deadline' : entries > 80000 ? 'entries' :
      bytes > 64 * 1024 * 1024 ? 'bytes' : undefined;
    result.truncated = !!result.limit;
    return result.truncated;
  };
  for (const configured of roots) {
    if (stop()) break;
    try {
      const root = await fs.realpath(configured);
      for (const dir of await fs.readdir(root, { withFileTypes: true })) {
        entries++;
        if (stop()) break;
        const date = recordingFolderDate(dir.name);
        if (!date || !dir.isDirectory() || date < localDate(from - dayMs) || date > localDate(until - 1)) continue;
        const folder = path.join(root, dir.name);
        try {
          for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
            entries++;
            if (stop()) break;
            if (!entry.isFile() || !/\.(flv|mp4|asr_meta\.json)$/iu.test(entry.name) || /^blank_/iu.test(entry.name)) continue;
            const start = mediaStart(entry.name, room);
            if (start === undefined) {
              const hour = replayHour(entry.name, date);
              if (hour === undefined) result.skipped++;
              else if (hour >= from && hour < until) candidates.push({ root, file: path.join(folder, entry.name), start: hour, hourOnly: true });
              continue;
            }
            if (start < until && start >= from - dayMs) candidates.push({ root, file: path.join(folder, entry.name), start });
          }
        } catch { result.offline++; }
      }
    } catch { signal.throwIfAborted(); result.offline++; }
  }
  const measured = new Set<string>();
  const sources = candidates.filter(c => !/\.json$/iu.test(c.file));
  let index = 0;
  async function measure(file: string): Promise<number | undefined> {
    // Match only freshly enumerated, in-root files. A stale snapshot never creates a recording.
    if (options.durations?.size) {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return;
      const key = fingerprint(file, stat), seconds = options.durations.get(key);
      if (validDuration(seconds)) {
        cacheHits++;
        options.onDuration?.(key, seconds);
        return seconds;
      }
    }
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const seconds = await duration(file, stat.size, async (offset, length) => {
        if (stop()) throw new Error('Media budget');
        const buffer = Buffer.alloc(Math.min(stat.size - offset, length));
        bytes += buffer.length;
        if (stop()) throw new Error('Media budget');
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        return buffer.subarray(0, bytesRead);
      });
      if (options.onDuration && validDuration(seconds)) {
        const key = fingerprint(file, stat);
        if (key === fingerprint(file, await handle.stat())) options.onDuration(key, seconds);
      }
      return seconds;
    } finally { await handle.close(); }
  }
  async function worker() {
    while (index < sources.length && !stop()) {
      const { root, file, start, hourOnly } = sources[index++];
      try {
        const resolved = await fs.realpath(file);
        if (!within(root, resolved)) { result.skipped++; continue; }
        const seconds = await measure(resolved);
        if (!validDuration(seconds)) { result.skipped++; continue; }
        if (hourOnly) { replays.push({ earliest: start, seconds }); continue; }
        measured.add(file.replace(/\.(flv|mp4)$/iu, ''));
        const end = Math.min(until, start + seconds * 1000);
        if (end > from) result.intervals.push([Math.max(start, from), end]);
      } catch { signal.throwIfAborted(); result.skipped++; }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  // Large ASR metadata is only needed when the corresponding media is missing or unreadable.
  for (const candidate of candidates) {
    if (/\.asr_meta\.json$/iu.test(candidate.file) && !measured.has(candidate.file.replace(/\.asr_meta\.json$/iu, ''))) {
      sources.push(candidate);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  signal.throwIfAborted();
  disjointReplays(replays, result, from, until);
  return { ...result, cacheHits };
}
