import { boundedReadEvidence, collectReadCitations } from './ReadToolEvidence';
import { parseMetrics, summarizeMetrics } from './RecordingMetrics';

function comparison(size: number) {
  const terms = ['你好', '早上好', '晚安', '再见', '吃饭'];
  const input = parseMetrics({ terms, fromDate: '2026-01-01', toDate: '2026-03-05',
    metrics: ['media', 'subtitle', 'danmaku'], groupBy: 'day' }, Date.parse('2026-04-01'));
  const dates = [...input.dates.keys()];
  const summary = summarizeMetrics(input, { offline: 0, skipped: 0, truncated: false,
    intervals: dates.map(date => [Date.parse(date), Date.parse(date) + 90000]) },
  { available: true, complete: true, rows: dates.flatMap(date => (['subtitle', 'danmaku'] as const)
    .map(kind => ({ date, kind, cues: 100, counts: [2, 4, 1, 0, 5] }))) });
  const rooms = Array.from({ length: size }, (_, i) => ({ roomId: String(100 + i), roomName: '主播' + i,
    kind: 'recording-metrics', evidenceId: 'r' + (100 + i) + '_metrics0', excerpt: '2026-01-01至2026-03-05，录播去重覆盖，' + '统计'.repeat(60),
    ...summary }));
  return { kind: 'recording-metrics', rooms, terms, groupBy: 'day', limited: false, fromDate: input.fromDate, toDate: input.toDate };
}

it.each([2, 8])('keeps every total, aligned term vector and citation for a large %i-room comparison', size => {
  const input = comparison(size);
  const result = boundedReadEvidence(input);
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result.data), 'utf8')).toBeLessThanOrEqual(6000);
  const data = result.data as { rooms: Array<{ total: unknown; groups: unknown[][] }>; terms: string[]; groupColumns: string[]; omittedGroupsPerRoom: number };
  expect(data.terms).toEqual(input.terms);
  expect(data.rooms.map(room => room.total)).toEqual(input.rooms.map(room => room.total));
  expect(data.omittedGroupsPerRoom).toBeGreaterThan(0);
  if (size === 2) expect(data.rooms[0].groups.length).toBeGreaterThan(0);
  if (data.rooms[0].groups.length) {
    expect(data.groupColumns).toEqual(['period', 'media.seconds', 'media.days', 'media.meanSecondsPerCoveredDay',
      'subtitle.files', 'subtitle.days', 'subtitle.cues', 'subtitle.occurrences',
      'danmaku.files', 'danmaku.days', 'danmaku.cues', 'danmaku.occurrences']);
  }
  for (const room of data.rooms) expect(room.groups).toEqual(input.rooms[0].groups.slice(0, 64 - data.omittedGroupsPerRoom)
    .map(group => [group.period, 90, 1, 90, 1, 1, 100, [2, 4, 1, 0, 5], 1, 1, 100, [2, 4, 1, 0, 5]]));
  const ids = new Set<string>();
  collectReadCitations(data, ids);
  expect([...ids]).toEqual(input.rooms.map(room => room.evidenceId));
  expect(input.rooms[0].groups).toHaveLength(64);
});

it('retains all 64 groups when they fit and fails closed on unsafe or oversized evidence', () => {
  const input = comparison(1);
  expect(boundedReadEvidence(input, 50000)).toEqual({ data: input, truncated: false });
  const ids = new Set<string>();
  collectReadCitations(boundedReadEvidence(input, 6000, text => text.includes('录播去重')).data, ids);
  collectReadCitations(boundedReadEvidence(input, 256).data, ids);
  collectReadCitations({ kind: 'recording-metrics', evidenceId: 'forged', total: {} }, ids);
  expect(ids.size).toBe(0);
  expect(boundedReadEvidence(input, 256).data).toMatchObject({ limited: true });
});

it('fits a full year of monthly comparisons across eight rooms with gaps kept as null', () => {
  const input = parseMetrics({ terms: [], fromDate: '2025-01-01', toDate: '2025-12-31',
    metrics: ['danmaku'], groupBy: 'month' }, Date.parse('2026-01-01'));
  const summary = summarizeMetrics(input, undefined, { available: true, complete: true,
    rows: [...input.dates.keys()].filter(date => !date.startsWith('2025-02'))
      .map(date => ({ date, kind: 'danmaku', cues: 5000, counts: [] })) });
  const rooms = Array.from({ length: 8 }, (_, i) => ({ roomId: String(100 + i), roomName: '主播' + i,
    kind: 'recording-metrics', evidenceId: 'r' + i + '_metrics0', excerpt: '全年，弹幕总计', ...summary }));
  const out = boundedReadEvidence({ kind: 'recording-metrics', rooms, terms: [], groupBy: 'month' });
  expect(out.data).toMatchObject({ omittedGroupsPerRoom: 0, groupColumns: ['period', 'danmaku.files', 'danmaku.days', 'danmaku.cues'] });
  for (const room of (out.data as { rooms: { groups: unknown[][] }[] }).rooms) {
    expect(room.groups).toHaveLength(12);
    expect(room.groups[1]).toEqual(['2025-02', null, null, null]);
    expect(room.groups[11]).toEqual(['2025-12', 31, 31, 155000]);
  }
});

it('keeps two years of monthly media results and their annual subtotals inside the QQ/comment tool envelope', () => {
  const input = parseMetrics({ terms: [], fromDate: '2025-01-01', toDate: '2026-12-31',
    metrics: ['media'], groupBy: 'month' }, Date.parse('2026-12-26T08:00:00Z'));
  const summary = summarizeMetrics(input, { offline: 0, skipped: 2, truncated: false,
    intervals: [...input.dates.keys()].map(day => [Date.parse(day), Date.parse(day) + 3600000]) });
  const room = { roomId: '100', roomName: '主播', evidenceId: 'r100_metrics0', excerpt: '2025年至今，录播去重覆盖',
    kind: 'recording-metrics', ...summary };
  const data = { kind: 'recording-metrics', terms: [], groupBy: 'month', rooms: [room] };
  const view = boundedReadEvidence(data, 6000).data as typeof data;
  expect(view.rooms[0].groups).toHaveLength(24);
  expect(view.rooms[0].yearTotals?.map(g => g.media?.seconds)).toEqual([365 * 3600, 360 * 3600]);
  const compressed = boundedReadEvidence(data, 2200).data as typeof data;
  expect(compressed.rooms[0].yearTotals).toEqual(room.yearTotals);
  expect(compressed.rooms[0].groups).toHaveLength(24);
  const many = { ...data, rooms: Array.from({ length: 8 }, (_, i) => ({ ...room, roomId: String(i + 1) })) };
  const tight = boundedReadEvidence(many, 3900);
  expect(Buffer.byteLength(JSON.stringify(tight.data))).toBeLessThanOrEqual(3900);
  expect(tight.data).toMatchObject({ yearTotalsOmitted: true,
    rooms: many.rooms.map(() => expect.objectContaining({ total: summary.total })) });
});

it('keeps short-range rankings, weekly term alignment and visible examples for each room', () => {
  const terms = ['甲', '乙', '丙'];
  const rooms = ['100', '200'].map(roomId => ({
    roomId, terms, limited: false, notice: '按原词序统计',
    ranking: terms.map((term, i) => ({ term, occurrences: (3 - i) * 31 })),
    days: Array.from({ length: 31 }, (_, i) => ({ date: i + 1, cues: 7, files: 1, counts: [3, 2, 1] })),
    weeks: Array.from({ length: 5 }, (_, i) => ({ monday: i, counts: [21, 14, 7] })),
    hits: Array.from({ length: 12 }, (_, i) => ({ evidenceId: roomId + '_' + i, text: '甲'.repeat(120) }))
  }));
  const result = boundedReadEvidence({ kind: 'recording-stats', rooms }, 2500);
  const data = result.data as { rooms: typeof rooms };
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(2500);
  expect(data.rooms).toHaveLength(2);
  const ids = new Set<string>();
  collectReadCitations(data, ids);
  for (const room of data.rooms) {
    expect(room.terms).toEqual(terms);
    expect(room.ranking).toEqual(rooms[0].ranking);
    expect(room.weeks).toEqual(rooms[0].weeks);
    expect(room.days).toBeUndefined();
    expect(ids.has(room.roomId + '_0')).toBe(true);
    expect(ids.has(room.roomId + '_11')).toBe(false);
  }
});
