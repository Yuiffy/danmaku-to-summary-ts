import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';
import { learnSession } from './runtime';
import { defaultFile, recall } from './store';
import { selectRows, validate } from './policy';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const config = { ai: { streamerMemory: { enabled: true, streamerIds: ['sui'] },
  streamerRegistry: { sui: { roomIds: ['100'] } } } };
function input(date: string, text: string) {
  const srtPath = path.join(root, date + '.srt');
  fs.writeFileSync(srtPath, '1\n00:00:01,000 --> 00:00:03,000\n' + text + '\n');
  return { root, config, session: { roomId: '100', startedAt: date + 'T20:00:00+08:00', sessionId: date }, srtPath };
}
const event = { category: 'anime', action: 'watch', entity: '星星', progress: '第2集', ids: ['T1'], speaker: 'host', targetDay: '' };

it('keeps rare progress and announcements with context when general discussion exceeds the budget', () => {
  const rows = Array.from({ length: 5000 }, (_, index) => ({ id: 'T' + index, kind: 'subtitle' as const,
    observedAt: '2026-12-24T12:00:00Z', source: '', text: '大家看一下' }));
  rows[1].text = '游戏通关啦';
  rows[4998].text = '明晚和小月联动';
  const selected = selectRows(rows);
  expect(selected.length).toBeLessThan(1200);
  expect(selected).toEqual(expect.arrayContaining([rows[0], rows[1], rows[2], rows[4997], rows[4998], rows[4999]]));
});
const provider = (...events: unknown[]) => jest.fn(async () => ({ text: JSON.stringify({ events }) }));
const query = (date: string | null = null, room = '100', at = Date.parse('2026-12-25T21:00:00+08:00')) =>
  recall(path.join(root, defaultFile), { room, date, at, question: '星星看到哪了', roots: [root] });

it('keeps dated history, latest progress, room isolation and idempotent receipts', async () => {
  const model = provider(event, event, { ...event, progress: '第3集' }, { ...event, ids: ['D1'] });
  const options = input('2026-12-24', '星星看到第2集');
  expect(await learnSession(options, model)).toMatchObject({ accepted: 1, discarded: 3 });
  expect(await learnSession(options, model)).toMatchObject({ status: 'cached' });
  expect(model).toHaveBeenCalledTimes(1);
  await learnSession(input('2026-12-25', '星星看到第3集'), provider({ ...event, progress: '第3集' }));
  expect(query()).toEqual([expect.objectContaining({ progress: '第3集', offset: 1 })]);
  expect(query('2026-12-24')[0].progress).toBe('第2集');
  expect(query(null, '200')).toEqual([]);
  expect(query(null, '100', Date.parse('2026-12-23'))).toEqual([]);
  await learnSession(input('2026-12-25', '无关内容'), provider());
  expect(query()[0].progress).toBe('第2集');
  const restored = input('2026-12-25', '星星看到第3集');
  expect(await learnSession(restored, model)).toMatchObject({ status: 'cached' });
  expect(query()[0].progress).toBe('第3集');
});

it('excludes verified guest speech before model dispatch', async () => {
  const options = input('2026-12-25', '星星看了第2集');
  fs.writeFileSync(options.srtPath.replace('.srt', '.asr_evidence.json'), JSON.stringify({
    version: 1, subtitleSha256: createHash('sha256').update(fs.readFileSync(options.srtPath)).digest('hex'),
    segments: [{ speaker: { status: 'row_supported', identityVerified: true, label: 'guest' } }]
  }));
  const model = provider(event);
  expect(await learnSession(options, model)).toMatchObject({ accepted: 0 });
  expect(model).not.toHaveBeenCalled();
});

it('does not treat review SRT voice labels as public identity or count the same source twice', async () => {
  const options = input('2026-12-25', '星星看了第2集');
  await learnSession(options, provider(event));
  const srtPath = options.srtPath.replace('.srt', '.speaker.srt');
  fs.writeFileSync(srtPath, '1\n00:00:01,000 --> 00:00:03,000\n[路人 0.9] 今天吃了年糕\n');
  let prompt = '';
  await learnSession({ ...options, srtPath }, async text => {
    prompt = text;
    return provider({ ...event, category: 'food', action: 'eat', entity: '年糕', progress: '' })();
  });
  expect(prompt).toContain('今天吃了年糕');
  expect(prompt).not.toContain('路人');
  expect(query()).toMatchObject([{ entity: '年糕' }]);
});

it.each([
  ['food', 'eat', '年糕', '今天吃了年糕'], ['food', 'drink', '奶茶', '下午喝了奶茶'],
  ['product', 'buy', '鼠标', '我买了鼠标'], ['recommendation', 'recommend', '耳机', '强烈推荐这个耳机'],
  ['movie', 'finish', '星球', '电影星球看完啦'], ['series', 'watch', '星球', '今天看了星球']
])('extracts %s %s with supporting text', async (category, action, entity, text) => {
  await learnSession(input('2026-12-25', text), provider({ ...event, category, action, entity, progress: '' }));
  expect(query()).toMatchObject([{ category, action, entity }]);
});

it('resolves rescheduling by evidence time and rejects invented dates', async () => {
  const plan = { ...event, category: 'collaboration', entity: '小月', progress: '', action: 'planned', targetDay: '2026-12-26' };
  await learnSession(input('2026-12-24', '后天和小月联动'), provider(plan));
  expect(query('2026-12-26')).toHaveLength(1);
  await learnSession(input('2026-12-25', '明天和小月联动改到后天'), provider({ ...plan, action: 'cancelled' },
    { ...plan, targetDay: '2026-12-27' }, { ...plan, targetDay: '2026-12-28' }));
  expect(query('2026-12-26')).toEqual([]);
  expect(query()).toEqual([expect.objectContaining({ targetDay: '2026-12-27' })]);
});

it('rejects non-host, private, hypothetical and unsupported claims', () => {
  for (const text of ['我想看星星第2集', '酒店看星星第2集', '星星']) {
    expect(validate({ events: [event] }, [{ id: 'T1', kind: 'subtitle', text, observedAt: new Date().toISOString(), source: '' }])).toEqual([]);
  }
  expect(validate({ events: [{ ...event, speaker: 'unknown' }] }, [{ id: 'T1', kind: 'subtitle',
    text: '星星看了第2集', observedAt: new Date().toISOString(), source: '' }])).toEqual([]);
});

it('does not retry ambiguous failures, dispatch for other rooms or commit changed evidence', async () => {
  const options = input('2026-12-25', '星星看了第2集');
  const fail = jest.fn(async () => { throw new Error('timeout'); });
  expect(await learnSession(options, fail)).toMatchObject({ status: 'failed' });
  await learnSession(options, fail);
  await learnSession({ ...options, session: { ...options.session, roomId: '200' } }, fail);
  expect(fail).toHaveBeenCalledTimes(1);
  const changed = input('2026-12-24', '星星看了第2集');
  expect(await learnSession(changed, async () => {
    fs.writeFileSync(changed.srtPath, 'changed');
    return provider(event)();
  })).toMatchObject({ status: 'failed' });
  expect(query()).toEqual([]);
});
