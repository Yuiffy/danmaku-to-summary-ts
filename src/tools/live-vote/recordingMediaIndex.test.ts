import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { indexMediaDurations, runMediaIndexer } from './recordingMediaIndex';
import { loadMediaIndex, mediaIndexFile } from '../../services/live-vote/questions/RecordingMediaIndex';
import { readMedia } from '../../services/live-vote/questions/RecordingMedia';
import { parseMetrics, summarizeMetrics } from '../../services/live-vote/questions/RecordingMetrics';
import { QuestionCorpus } from '../../services/live-vote/questions/QuestionCorpus';

const signal = new AbortController().signal;
const room = '100', at = Date.parse('2026-01-02T12:00:00+08:00');
const query = { fromDate: '2025-01-01', toDate: '2026-01-02', metrics: ['media'], groupBy: 'month', terms: [] };
const input = parseMetrics(query, at);
let root: string, recordings: string, directory: string, file: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'duration-index-'));
  recordings = path.join(root, '100_主播');
  directory = path.join(root, 'index');
  file = path.join(recordings, '2025_12_31', '2025_12_31_23_59_30_clip.asr_meta.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{"mediaDurationSeconds":150}');
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
const rebuild = () => indexMediaDurations(directory, room, [recordings], signal, at);
async function scan() {
  return readMedia([recordings], room, input.from, input.until, signal,
    { durations: await loadMediaIndex(directory, room, signal) });
}

it('uses raw durations across year boundaries, verifies file identity and only writes in maintenance', async () => {
  const cold = await scan();
  expect(cold.cacheHits).toBe(0);
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  // A snapshot created during a recording must not store the shorter clipped query result.
  expect(await indexMediaDurations(directory, room, [recordings], signal, at - 36 * 3600000))
    .toMatchObject({ entries: 1, published: true, reused: 0 });
  const hot = await scan();
  expect(hot.cacheHits).toBe(1);
  expect(hot.intervals).toEqual(cold.intervals);
  expect(summarizeMetrics(input, hot).yearTotals).toMatchObject([
    { year: '2025', media: { seconds: 30 } }, { year: '2026', media: { seconds: 120 } }
  ]);
  expect(await rebuild()).toMatchObject({ entries: 1, published: true, reused: 1 });
  const snapshot = mediaIndexFile(directory, room);
  const original = await fs.readFile(snapshot, 'utf8');
  expect(original).not.toContain('clip');
  await fs.writeFile(file, '{"mediaDurationSeconds":160}');
  await fs.utimes(file, new Date(0), new Date(1));
  expect(await scan()).toMatchObject({ cacheHits: 0 });
  expect(summarizeMetrics(input, await scan()).total.media?.seconds).toBe(160);
  const earlier = path.join(path.dirname(file), '2025_12_31_12_00_00_extra.asr_meta.json');
  await fs.writeFile(earlier, '{"mediaDurationSeconds":10}');
  expect(summarizeMetrics(input, await scan()).total.media?.seconds).toBe(170);
  await fs.unlink(file);
  expect(summarizeMetrics(input, await scan()).total.media?.seconds).toBe(10);
  expect(await fs.readFile(snapshot, 'utf8')).toBe(original);
});

it('keeps a good snapshot if storage goes offline and ignores corrupt or wrongly scoped hints', async () => {
  await rebuild();
  const snapshot = mediaIndexFile(directory, room);
  const original = await fs.readFile(snapshot, 'utf8');
  const result = await indexMediaDurations(directory, room, [path.join(root, 'missing')], signal, at);
  expect(result).toMatchObject({ published: false, offline: 1 });
  expect(await fs.readFile(snapshot, 'utf8')).toBe(original);
  const row = JSON.parse(original);
  for (const invalid of ['{', JSON.stringify({ ...row, room: '200' }), JSON.stringify({ ...row, version: 100 }),
    JSON.stringify({ ...row, entries: [[row.entries[0][0], -1]] })]) {
    await fs.writeFile(snapshot, invalid);
    const data = await scan();
    expect(data.cacheHits).toBe(0);
    expect(summarizeMetrics(input, data).total.media?.seconds).toBe(150);
  }
  expect(() => mediaIndexFile(directory, '../')).toThrow();
  await expect(loadMediaIndex(directory, room, AbortSignal.abort())).rejects.toThrow();
  await expect(indexMediaDurations(directory, room, [recordings], AbortSignal.abort())).rejects.toThrow();
});

it('indexes only configured rooms and serves monthly and yearly totals through the corpus', async () => {
  const config = path.join(root, 'config.json');
  const questions = { enabled: true, providerConfigPath: path.join(root, 'unused.json'),
    recordingRoots: { [room]: [recordings] }, lexical: { enabled: true, directory } };
  await fs.writeFile(config, JSON.stringify({ questions }));
  await expect(runMediaIndexer(['--config', config, '--room', '200'], signal)).rejects.toThrow('not configured');
  await expect(runMediaIndexer(['--config', config, '--path', 'other'], signal)).rejects.toThrow('Usage');
  await runMediaIndexer(['--config', config, '--room', room], signal);
  const corpus = new QuestionCorpus(questions, { uid: 'u', roomId: room, question: '今年对比去年，每月时长', askedAt: at }, signal);
  try {
    const data = await corpus.metrics(query);
    expect(data.rooms[0].total.media?.seconds).toBe(150);
    expect(data.rooms[0].yearTotals).toHaveLength(2);
    expect(JSON.stringify(data)).not.toContain('clip.asr_meta');
  } finally { await corpus.close(); }
});
