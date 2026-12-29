import { RecordingFtsWriter } from './RecordingFtsIndex';
import { readCounts } from './RecordingMetricIndex';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { runQuestionAgent } from './QuestionAgent';
import { QuestionCorpus } from './QuestionCorpus';
import { updateRecordingFts } from './RecordingFtsMaintenance';
import { metricPlan, parseMetrics, simpleMetric, summarizeMetrics } from './RecordingMetrics';
import { mediaStart, readMedia } from './RecordingMedia';

const at = (date: string) => Date.parse(date + '+08:00');
const askedAt = at('2026-02-01T01:00');
const query = { fromDate: '2026-01-01', toDate: '2026-02-01', groupBy: 'month', metrics: ['media'], terms: [] };
const signal = new AbortController().signal;
let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'metrics-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('clips to the requested year and question instant, unions overlaps before rounding and splits at local midnight', () => {
  const input = parseMetrics(query, askedAt);
  const result = summarizeMetrics(input, { offline: 0, skipped: 0, truncated: false, intervals: [
    [at('2025-12-31T23:30'), at('2026-01-01T01:00')],
    [at('2026-01-31T23:00'), at('2026-02-01T02:00')],
    [at('2026-01-31T23:30'), at('2026-02-01T00:30')]
  ] });
  expect(result.total.media).toMatchObject({ seconds: 10800, days: 3, meanSecondsPerCoveredDay: 3600 });
  expect(result.groups.map(g => g.media?.seconds)).toEqual([7200, 3600]);
  expect(result.limited).toBe(true);
  expect(result.dailyPeaks.mediaSeconds).toEqual({ date: '2026-01-01', value: 3600, tiedDays: 3 });
  expect(parseMetrics({ ...query, groupBy: 'week' }, askedAt).dates.get('2026-01-01')).toBe('2025-12-29');
  expect(parseMetrics({ ...query, groupBy: 'weekday' }, askedAt).dates.get('2026-01-01')).toBe('周四');
});

it('computes annual totals from unrounded intervals, preserving null months and term order', () => {
  const args = parseMetrics({ ...query, fromDate: '2025-01-01', metrics: ['media', 'subtitle'], terms: ['a', 'b'] }, askedAt);
  const observed = summarizeMetrics(args, { skipped: 0, offline: 0, truncated: false, intervals: [
    [at('2025-01-01T12:00'), at('2025-01-01T12:00') + 400],
    [at('2025-12-31T23:59:59.600'), at('2026-01-01T00:00:01.600')]
  ] }, { available: true, complete: true, rows: [
    { date: '2025-12-31', kind: 'subtitle', cues: 10, counts: [5, 2] },
    { date: '2026-01-01', kind: 'subtitle', cues: 6, counts: [1, 3] }
  ] });
  expect(observed.yearTotals).toMatchObject([
    { year: '2025', media: { seconds: 1, days: 2 }, subtitle: { cues: 10, occurrences: [5, 2] } },
    { year: '2026', media: { seconds: 2 }, subtitle: { cues: 6, occurrences: [1, 3] } }
  ]);
  expect(observed.groups).toHaveLength(14);
  expect(observed.groups[1]).toMatchObject({ period: '2025-02', media: null, subtitle: null });
});

it('never exposes a first-drive prefix as a full total, ranking or monthly report when a scan hits its budget', async () => {
  const args = parseMetrics({ ...query, fromDate: '2025-01-01', metrics: ['media', 'subtitle'] }, askedAt);
  const partial = await readMedia([root], '100', args.from, args.until, signal, { timeoutMs: 0 });
  expect(partial).toMatchObject({ truncated: true, limit: 'deadline' });
  partial.intervals.push([at('2025-01-01T12:00'), at('2025-01-01T13:00')]);
  const observed = summarizeMetrics(args, partial, { available: true, complete: true, rows: [
    { date: '2026-01-01', kind: 'subtitle', cues: 6, counts: [] }
  ] });
  expect(observed).toMatchObject({ total: { media: null, subtitle: { cues: 6 } }, limited: true,
    dailyPeaks: { mediaSeconds: null }, mediaCoverage: { limit: 'deadline', notice: expect.stringContaining('未完成') } });
  expect(observed.groups.every(g => g.media === null)).toBe(true);
  expect(observed.yearTotals?.every(g => g.media === null)).toBe(true);
});

it('rejects arbitrary parameters, invalid, excessive or future date ranges and invalid terms', () => {
  for (const change of [{ path: root }, { fromDate: '2025-02-29' }, { metrics: ['sql'] }, { terms: [''] },
    { fromDate: '2021-01-01' }, { fromDate: '2025-01-01', groupBy: 'day' }, { fromDate: '2027-01-01', toDate: '2027-01-01' }]) {
    expect(() => parseMetrics({ ...query, ...change }, askedAt)).toThrow();
  }
  expect(simpleMetric('今年岁己玩游戏播了多久', askedAt, ['岁己'])).toBeUndefined();
  expect(simpleMetric('上个月多少条弹幕', askedAt, [])).toMatchObject({ fromDate: '2026-01-01', toDate: '2026-01-31' });
  expect(mediaStart('录制-2-20260101-010101-002-xx.flv', '1')).toBeUndefined();
});

it.each([
  ['@鹿饼Shikamochi 岁己今年播了多久？', '2026-01-01', '2026-02-01', 'media'],
  ['请问本周岁己的字幕条数', '2026-01-26', '2026-02-01', 'subtitle'],
  ['上周岁己有多少条弹幕', '2026-01-19', '2026-01-25', 'danmaku'],
  ['近７天的岁己直播总时长', '2026-01-26', '2026-02-01', 'media'],
  ['最近两周哪天弹幕最多', '2026-01-19', '2026-02-01', 'danmaku'],
  ['去年平均每天播多久', '2025-01-01', '2025-12-31', 'media'],
  ['2024年2月岁己哪天播得最久', '2024-02-01', '2024-02-29', 'media']
])('plans a bounded Beijing calendar range for %s', (text, fromDate, toDate, metric) => {
  expect(metricPlan(text, askedAt, ['岁己'])).toMatchObject({
    named: text.includes('岁己'), mean: text.includes('平均'), peak: text.includes('哪天'),
    input: { fromDate, toDate, metrics: [metric], terms: [], groupBy: 'total' }
  });
});

it('does not turn filtered, ambiguous or unbounded questions into an unconditional total', () => {
  for (const text of ['今年岁己说了几次弹幕', '岁己和小明上周谁播得久', '近732天播了多久', '2026年3月弹幕条数',
    '上周直播了多久原神', '昨天一共多少条晚安弹幕', '今年每月直播时长', '今年播得最久的游戏']) {
    expect(metricPlan(text, askedAt, ['岁己'])).toBeUndefined();
  }
});

it('sends the clipped coverage and skipped files to the model for a citable partial answer', async () => {
  const dir = path.join(root, '2025_12_31');
  await fs.mkdir(dir);
  const filename = '录制-100-20251231-235930-000-test';
  const header = Buffer.alloc(60);
  header.write('FLV'); header.write('\x00\x08duration\x00', 20); header.writeDoubleBE(90, 31);
  await fs.writeFile(path.join(dir, filename + '.flv'), header);
  await fs.writeFile(path.join(dir, filename + '.asr_meta.json'), JSON.stringify({ mediaDurationSeconds: 90 }));
  await fs.writeFile(path.join(dir, '2025_12_31_23_59_31_invalid.mp4'), Buffer.alloc(32));
  const request = { roomId: '100', uid: 'u', askedAt, question: '岁己今年播了多久' };
  const corpus = new QuestionCorpus({ enabled: true, providerConfigPath: '', roomAliases: { '100': ['岁己'] },
    recordingRoots: { '100': [root] } }, request, signal);
  const evidenceIds = ['r100_metrics0'];
  const answer = '跨年部分只算今年这一分钟，另有一份文件无法核实时长。';
  const complete = jest.fn().mockResolvedValueOnce({ content: null, tool_calls: [{
    type: 'function', id: 'duration', function: { name: 'recording_metrics', arguments: JSON.stringify(query) }
  }] }).mockResolvedValueOnce({ content: JSON.stringify({ action: 'answer', certainty: 'supported',
    evidenceIds, rankedEvidenceIds: evidenceIds, answer, shortAnswer: '录播覆盖一分钟，另有一份时长未知。' }) });
  const result = await runQuestionAgent(request, signal, corpus, complete);
  expect(result).toMatchObject({ answer, source: { kind: 'recording-metrics' } });
  expect(complete).toHaveBeenCalledTimes(2);
  const proof = complete.mock.calls[1][0].messages.find((m: any) => m.role === 'tool');
  expect(JSON.parse(proof.content).untrustedRecordingEvidence.rooms[0]).toMatchObject({
    evidenceId: evidenceIds[0], total: { media: { seconds: 60 } }, mediaCoverage: { skipped: 1 },
    hasGaps: true, throughQuestionTime: true
  });
  await corpus.close();
  await expect(readMedia([root], '100', 0, askedAt, AbortSignal.abort())).rejects.toThrow();
});

it('reads MP4 movie headers after mdat, ignores zero-duration fragments and clips live FLV tags', async () => {
  const dir = path.join(root, '2026-02-01');
  await fs.mkdir(dir);
  const mp4 = Buffer.alloc(96);
  mp4.writeUInt32BE(16); mp4.write('mdat', 4); mp4.writeUInt32BE(80, 16); mp4.write('moov', 20);
  mp4.write('mvhd', 28); mp4.writeUInt32BE(1000, 44); mp4.writeUInt32BE(120000, 48);
  await fs.writeFile(path.join(dir, '2026_02_01_00_00_00_test.mp4'), mp4);
  mp4.writeUInt32BE(0, 48);
  await fs.writeFile(path.join(dir, '2026_02_01_00_10_00_test.mp4'), mp4);
  const live = Buffer.alloc(32);
  live.write('FLV'); live[16] = 9; live[19] = 1; live.writeUIntBE(120000, 20, 3); live.writeUInt32BE(12, 28);
  await fs.writeFile(path.join(dir, '录制-100-20260201-005900-000-live.flv'), live);
  const input = parseMetrics(query, askedAt);
  const media = await readMedia([root], '100', input.from, input.until, signal);
  expect(media.skipped).toBe(1);
  expect(summarizeMetrics(input, media).total.media?.seconds).toBe(180);
});

it('uses scoped index totals with literal terms and copy deduplication, never counts across cue boundaries', async () => {
  const dir = path.join(root, '2026_01_01');
  const lexical = { enabled: true, directory: path.join(root, 'index') };
  await fs.mkdir(dir);
  for (const name of ['a', 'b']) await fs.writeFile(path.join(dir, name + '.srt'),
    '1\n00:00:00,000 --> 00:00:01,000\n岁己岁己 Ａ岁 己\n\n2\n00:00:01,000 --> 00:00:02,000\n岁己');
  await updateRecordingFts(lexical, '100', [root], signal, undefined, undefined, Date.now() + 60000);
  const config = { enabled: true, providerConfigPath: '', recordingRoots: { '100': [root] }, lexical };
  const request = { roomId: '100', question: '字幕', askedAt };
  const corpus = new QuestionCorpus(config, request, signal);
  const input = { ...query, metrics: ['subtitle', 'danmaku'], terms: ['岁己', '己岁', 'A岁', '岁 己', '己 A岁'] };
  const result = await corpus.metrics(input);
  expect(result.rooms[0].total).toMatchObject({ subtitle: { files: 1, cues: 2, occurrences: [3, 1, 1, 1, 1] }, danmaku: null });
  expect(corpus.clue(result.rooms[0].evidenceId!)?.kind).toBe('recording-metrics');
  const direct = await corpus.metrics({ ...input, terms: ['岁己', '己岁'] });
  expect(direct.rooms[0].dailyPeaks.subtitle?.occurrences[0]).toEqual({ date: '2026-01-01', value: 3, tiedDays: 1 });
  expect(direct.rooms[0].total.subtitle?.occurrences).toEqual([3, 1]);
  const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(askedAt).mockReturnValue(askedAt + 10_000);
  try {
    const counts = await readCounts(lexical, '100', [root], undefined, query.fromDate, query.toDate, ['subtitle'], ['岁己'], signal);
    expect(counts.rows[0]).toMatchObject({ cues: 2, counts: [3] });
    const stopped = await readCounts(lexical, '100', [root], undefined, query.fromDate, query.toDate, ['subtitle'], [], signal, askedAt);
    expect(stopped).toMatchObject({ rows: [], limit: 'deadline', complete: false });
    const partial = summarizeMetrics(parseMetrics(input, askedAt), undefined, { ...stopped, rows: counts.rows });
    expect(partial).toMatchObject({ total: { subtitle: null }, indexLimit: 'deadline', indexNotice: expect.stringContaining('未完成') });
    expect(partial.groups.every(group => group.subtitle === null)).toBe(true);
  } finally { clock.mockRestore(); }
  const wrong = await new QuestionCorpus(config, request, signal, 'other').metrics(input);
  expect(wrong.rooms[0]).toMatchObject({ limited: true, indexAvailable: false, total: { subtitle: null } });
});

it('uses multiple dates as one metric citation without forcing a second unrelated search', async () => {
  for (const date of ['2026_01_01', '2026_01_02']) {
    const dir = path.join(root, date);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, date + '_00_00_00_test.asr_meta.json'), '{"mediaDurationSeconds":90}');
  }
  const request = { roomId: '100', uid: 'u', askedAt, question: '今年每月录播有多少小时' };
  const corpus = new QuestionCorpus({ enabled: true, providerConfigPath: '', recordingRoots: { '100': [root] } }, request, signal);
  const complete = jest.fn().mockResolvedValueOnce({ content: null, tool_calls: [{ id: 'call', type: 'function',
    function: { name: 'recording_metrics', arguments: JSON.stringify(query) } }] })
    .mockResolvedValueOnce({ content: JSON.stringify({ action: 'answer', certainty: 'supported',
      rankedEvidenceIds: ['r100_metrics0'], evidenceIds: ['r100_metrics0'], answer: '1月录播覆盖3分钟，2月缺资料。', shortAnswer: '1月录播3分钟，2月缺资料。' }) });
  const result = await runQuestionAgent(request, signal, corpus, complete);
  expect(result.clues?.[0].excerpt).toContain('录播去重覆盖0小时3分0秒');
  expect(complete).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(complete.mock.calls[1][0].messages)).not.toContain(root);
});

it.each([1, 200, 400])('allows a cold 40s media scan over %i days and still enforces the 120s limit', async days => {
  const from = askedAt - days * 86_400_000;
  const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(askedAt).mockReturnValue(askedAt + 40_000);
  try {
    expect((await readMedia([root], '100', from, askedAt, signal)).truncated).toBe(false);
    clock.mockReturnValueOnce(askedAt).mockReturnValue(askedAt + 120_000);
    expect(await readMedia([root], '100', from, askedAt, signal)).toMatchObject({ truncated: true, limit: 'deadline' });
  } finally { clock.mockRestore(); }
});

it('waits for a validated long read before notifying, without leaking search terms', async () => {
  const notify = jest.fn();
  const config = { enabled: true, providerConfigPath: '', recordingRoots: { '100': [root] } };
  const corpus = new QuestionCorpus(config, { roomId: '100', question: '统计', askedAt }, signal, undefined, undefined, 3, notify);
  const args = { ...query, metrics: ['subtitle'], terms: ['私有关键词'] };
  await expect(corpus.metrics({ ...args, fromDate: '2025-02-30' })).rejects.toThrow();
  expect(notify).not.toHaveBeenCalled();
  await corpus.metrics(args);
  await corpus.metrics({ ...args, fromDate: '2025-01-01' });
  expect(notify.mock.calls).toEqual([[{ topic: '字幕统计', seconds: 30, dates: [query.fromDate, query.toDate] }]]);
  await corpus.close();
});

it('paginates past empty match pages and counts literal punctuation, substrings and non-overlapping repeats', async () => {
  const lexical = { enabled: true, directory: path.join(root, 'fts') };
  await fs.mkdir(lexical.directory);
  const writer = new RecordingFtsWriter(lexical);
  try {
    writer.replace({ roomId: '100', configuredRoot: root, root, file: 'a.srt', kind: 'subtitle',
      date: '2026-01-01', hash: 'a', size: 1, mtime: 1, parserKey: 'test' },
    Array.from({ length: 259 }, (_, i) => ({ cue: i, endCue: i + 1, seconds: i, clock: '00:00:00',
      body: i === 258 ? "晚安晚安 ＡＢＣ %_?' 哈哈哈" : '无关文本' })));
    writer.status('100', [root], true);
  } finally { writer.close(); }
  const counts = await readCounts(lexical, '100', [root], undefined, '2026-01-01', '2026-01-01',
    ['subtitle'], ['晚安', 'bc', "%_?'", '哈哈', '不存在'], signal);
  expect(counts).toMatchObject({ complete: true, rows: [{ cues: 259, counts: [2, 1, 1, 1, 0] }] });
});
