import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { readMedia } from './RecordingMedia';
import { parseMetrics, summarizeMetrics } from './RecordingMetrics';

function words(...values: number[]) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => data.writeUInt32BE(value, i * 4));
  return data;
}
function box(name: string, ...parts: Buffer[]) {
  const body = Buffer.concat(parts);
  return Buffer.concat([words(body.length + 8), Buffer.from(name), body]);
}
const movie = box('moov', box('mvhd', words(0, 0, 0, 1000, 0)),
  box('trak', box('tkhd', words(0, 0, 0, 1)),
    box('mdia', box('mdhd', words(0, 0, 0, 1000)), box('hdlr', words(0, 0), Buffer.from('vide')))),
  box('mvex', box('trex', words(0, 1, 1, 0, 0, 0))));
function fragment(seq: number, timestamp: number, bytes = 100, useDefault = false) {
  const run = useDefault ? words(0x200, 1, bytes) : words(0x300, 1, 500, bytes);
  return Buffer.concat([box('moof', box('mfhd', words(0, seq)),
    box('traf', box('tfhd', words(8, 1, 500)), box('tfdt', words(0x1000000, 1, timestamp)), box('trun', run))),
  box('mdat', Buffer.alloc(bytes))]);
}
let root: string, dir: string;
const signal = new AbortController().signal;
const from = Date.parse('2026-01-25T00:00:00+08:00'), until = from + 86400000;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'recording-fragments-'));
  dir = path.join(root, '2026-01-25');
  await fs.mkdir(dir);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('uses elapsed track time when mvhd is zero, excluding an incomplete last fragment and high initial clock', async () => {
  const file = path.join(dir, '2026_01_25_00_00_00_chat.mp4');
  const last = fragment(12, 19000);
  const data = Buffer.concat([movie, fragment(10, 18000), fragment(11, 18500, 300000, true), last.subarray(0, -2)]);
  await fs.writeFile(file, data);
  const cache = new Map<string, number>();
  const result = await readMedia([root], '100', from, until, signal, { onDuration: (key, n) => cache.set(key, n) });
  expect(result).toMatchObject({ skipped: 0, intervals: [[from, from + 1000]] });
  expect([...cache.values()]).toEqual([1]);
  await fs.appendFile(file, last.subarray(-2));
  const updated = await readMedia([root], '100', from, until, signal, { durations: cache });
  expect(updated).toMatchObject({ cacheHits: 0, skipped: 0, intervals: [[from, from + 1500]] });
});

it('rejects bogus fragment payloads and uses the existing metadata fallback', async () => {
  const stem = path.join(dir, '2026_01_25_00_00_00_chat');
  const bad = fragment(1, 3000);
  bad.writeUInt32BE(999, bad.indexOf('trun') + 16);
  await fs.writeFile(stem + '.mp4', Buffer.concat([movie, bad]));
  await fs.writeFile(stem + '.asr_meta.json', JSON.stringify({ mediaDurationSeconds: 65 }));
  expect(await readMedia([root], '100', from, until, signal)).toMatchObject({ skipped: 1, intervals: [[from, from + 65000]] });
});

it('counts hour-only replays only when any possible start is on the same day, in scope and disjoint', async () => {
  const data = box('moov', box('mvhd', words(0, 0, 0, 1000, 3600400)));
  for (const h of [10, 14, 15, 18, 23]) {
    await fs.writeFile(path.join(dir, '【直播回放】午场 2026年01月25日' + h + '点场.mp4'), data);
  }
  await fs.writeFile(path.join(dir, '2026_01_25_19_45_00_original.mp4'), data);
  const media = await readMedia([root], '100', from, until, signal);
  expect(media).toMatchObject({ skipped: 4, dayOnly: [{ date: '2026-01-25', seconds: 3600.4 }] });
  const args = parseMetrics({ fromDate: '2025-12-31', toDate: '2026-01-25', groupBy: 'month', metrics: ['media'], terms: [] }, until);
  const report = summarizeMetrics(args, media);
  expect(report.total.media).toMatchObject({ days: 1, seconds: 7201 });
  expect(report.yearTotals![1].media).toEqual(report.total.media);
  expect(report.groups[1].media).toEqual(report.total.media);
  expect(report.dailyPeaks.mediaSeconds).toMatchObject({ date: '2026-01-25', value: 7201 });
  const early = await readMedia([root], '100', from, from + 11 * 3600000, signal);
  expect(early.dayOnly).toBeUndefined();
  expect(early.skipped).toBe(1);
});
