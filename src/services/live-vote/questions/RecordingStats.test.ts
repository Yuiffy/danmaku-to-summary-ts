import { verifiedCount, intervalSeconds, investigationModel, parseStats, recordingStats } from './RecordingStats';

test('counts word occurrences, matched lines and adjacent groups without counting live copies or future cues', async () => {
  const date = '2026-12-18', root = '/root';
  const v = parseStats({ fromDate: date, toDate: date, terms: ['甲甲', '小甲'], gapSeconds: 30, kind: 'subtitle' });
  const rows = [0, 1, 40, 300].map(seconds => ({ seconds, text: '小甲甲甲甲' }));
  const files = ['2026_12_18_20_00_00_show_merged.srt', '2026_12_18_20_00_30_show.live.srt'].map(file => ({ file, date, root }));
  const result = await recordingStats(v, files, async () => rows, (_, i) => i, () => {}, false, Date.parse(date + 'T20:01:00+08:00'));
  expect(result).toMatchObject({ scanned: 1, limited: true, cues: 3, matchedCues: 3,
    ranking: [{ occurrences: 6, clusters: 2 }, { occurrences: 3, clusters: 2 }], weeks: [{ counts: [6, 3] }] });
});
test('uses the interval union, never subtitle offsets, for known duration', () => {
  expect(intervalSeconds([[10, 25], [1, 15], [40, 43]])).toBe(27);
  expect(intervalSeconds([])).toBeNull();
});
test('respects explicit alternate models and keeps unrelated requests on their original route', () => {
  expect(investigationModel('岁己提到几次游戏', 'gpt-6-luna')).toBe('gpt-6.3-astra');
  expect(investigationModel('日常聊天', 'gpt-6-luna')).toBe('gpt-6-luna');
  expect(investigationModel('岁己上次玩什么游戏', 'custom')).toBe('custom');
});

test('a failed generation can only recover cited literal counts, not inferred claims or model-supplied terms', () => {
  const room = { kind: 'subtitle', fromDate: '2026-12-01', toDate: '2026-12-01', scanned: 2,
    ranking: [{ term: '谢谢', occurrences: 3 }], hits: [{ evidenceId: 'ev1' }] };
  expect(verifiedCount({ rooms: [room] }, '字幕谢谢几次')?.answer).toContain('字面出现3次');
  expect(verifiedCount({ rooms: [room] }, '她道谢几次')).toBeUndefined();
  expect(verifiedCount({ rooms: [room] }, '字幕水果几次')).toBeUndefined();
  expect(verifiedCount({ rooms: [room, room] }, '字幕谢谢几次')).toBeUndefined();
});
