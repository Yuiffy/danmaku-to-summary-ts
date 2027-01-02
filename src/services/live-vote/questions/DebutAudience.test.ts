import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createDaiyuQuestionCompletion } from './DaiyuQuestionClient';
import { debutQuestion, readDebutEvidence } from './DebutAudience';
import { LiveQuestionSession } from './LiveQuestionSession';
import { AgentComplete, runQuestionAgent } from './QuestionAgent';
import { QuestionCorpus } from './QuestionCorpus';
import { formatQuestionAnswer, formatQuestionRecord, LiveQuestionConfig, NO_EVIDENCE, parseLiveQuestion, validateQuestionConfig } from './QuestionPolicy';
import { questionScope } from './QuestionScope';
import { readRecordingStats } from './QuestionTools';

const date = '2026-12-31';
const now = Date.parse(date + 'T22:10:00+08:00');
const text = '@鹿饼 今晚四个新人首播，有多少本直播间的观众跑过去看';
const request = { roomId: '100', uid: '1', askedAt: now, question: parseLiveQuestion(text)! };
const signal = new AbortController().signal;
const hour = (time: string) => Date.parse(date + 'T' + time + '+08:00');
const chat = (uid: string, name: string, time: string, body = '好耶') =>
  '<d p="1,1,25,1,' + hour(time) + ',0,' + uid + ',0" user="' + name + '">' + body + '</d>';
const xml = (room: string, content: string) => '<i><BililiveRecorderRecordInfo roomid="' + room +
  '" start_time="2026-12-31T19:00:00+08:00"/>' + content + '</i>';
const plan = (args: unknown = { kind: 'debut_audience', date }) => ({ content: null, tool_calls: [{
  type: 'function' as const, id: 'call_1', function: { name: 'recording_stats', arguments: JSON.stringify(args) }
}] });
const review = (answer = '按弹幕统计，两边共4人发言，在首播发了9条，不含潜水。', shortAnswer = '两边发言4人') => ({
  content: JSON.stringify({ action: 'answer', certainty: 'supported', answer, shortAnswer,
    rankedEvidenceIds: ['r100_debut'], evidenceIds: ['r100_debut'] })
});

let root: string;
let config: LiveQuestionConfig;
const folder = (id: string) => path.join(root, id + '_主播' + id);
const dir = (id: string) => path.join(folder(id), '2026_12_31');
const file = (id: string, name = '直播.xml') => path.join(dir(id), name);
const query = (options = config, input = request) => new QuestionCorpus(options, input, signal, '99');

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'debut-audience-'));
  const ids = ['200', '300', '400', '500'];
  const recordingRoots = Object.fromEntries(ids.map(id => [id, [folder(id)]]));
  config = { enabled: true, providerConfigPath: path.join(root, 'provider.json'), recordingRoots: { '100': [folder('100')] },
    debutEvents: { [date]: { start: '18:50', end: '21:05', recordingRoots } } };
  for (const id of ['100', ...ids]) await fs.mkdir(dir(id), { recursive: true });
  // A live XML need not have its closing tag yet. Local answers after the debuts still identify the same audience.
  await fs.writeFile(file('100'), '<i>' + chat('10', '甲', '21:20') + chat('10', '小甲', '21:30') +
    chat('11', '小乙', '22:10') + chat('12', '小丙', '22:00') + chat('13', '小丁', '18:00') +
    chat('14', '小戊', '17:59:59') + chat('15', '小己', '22:10:01') + chat('16', '小庚', '21:22', text) +
    chat('99', '机器人', '20:22') + chat('0', '匿名', '20:22') + '<d p="1,1,1');
  const first = chat('10', '甲新昵称', '18:50') + chat('10', '甲新昵称', '19:00:01') +
    chat('11', '小乙', '19:01') + chat('12', '小丙', '19:02') + chat('13', '小丁', '19:03');
  await fs.writeFile(file('200'), xml('200', first));
  await fs.copyFile(file('200'), file('200', 'archive.xml'));
  await fs.writeFile(file('200', 'reconnect.xml'), xml('200', chat('10', '甲新昵称', '19:00:01') +
    chat('10', '甲新昵称', '19:00:02')));
  await fs.writeFile(file('300'), xml('300', chat('10', '小甲', '19:40') + chat('11', '小乙', '19:50') +
    chat('10', '小甲', '18:49:59') + chat('10', '小甲', '21:05') + chat('10', '小甲', '19:55', '@鹿饼 你好')));
  await fs.writeFile(file('400'), xml('400', '<sc uid="11" user="小乙" ts="3700">支持</sc>' + chat('42', '小甲', '20:04')));
  await fs.writeFile(file('500'), xml('500', ['0', '14', '15', '16', '99', '10000'].map(id => chat(id, '小甲', '20:40')).join('')));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('keeps the four event roots out of generic retrieval and measures a union, not a sum or a search sample', async () => {
  validateQuestionConfig(config);
  expect(questionScope(config, '100', '主播200和主播300')).toEqual([expect.objectContaining({ roomId: '100' })]);
  const corpus = query();
  const proof = await corpus.debut!.read();
  expect(proof.ranking).toEqual({ people: 4, messages: 9, tied: true, top: [
    { name: '小甲', count: 4 }, { name: '小乙', count: 3 }, { name: '小丙', count: 1 }
  ] });
  expect(proof.excerpt).toContain('末位有并列');
  expect(corpus.clue(proof.evidenceId)).toMatchObject({ kind: 'recording-metrics', date, roomId: '100', excerpt: proof.excerpt });
  expect(JSON.stringify(proof)).not.toMatch(/小丁|小己|senderUid|好耶|reconnect|机器人|甲新昵称/u);
  await corpus.close();
});

it('answers the actual live mention once, with a measured leaderboard even when the model omits it from the short answer', async () => {
  const complete = jest.fn().mockResolvedValueOnce(plan()).mockResolvedValueOnce(review());
  const send = jest.fn(), record = jest.fn().mockResolvedValue(undefined);
  const session = new LiveQuestionSession(config, async (input, token) => {
    const corpus = new QuestionCorpus(config, input, token, '99');
    try { return await runQuestionAgent(input, token, corpus, complete); }
    finally { await corpus.close(); }
  }, send, '99', 40, (_, uid) => uid === '1', record);
  const message = { text, sentAt: now, roomId: '100', uid: '1' };
  expect(session.ingest({ ...message, uid: '2' }, () => true, now)).toBe(false);
  expect(session.ingest(message, () => true, now)).toBe(true);
  await session.flush();
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[0][0]).toMatchObject({ phase: 'plan', toolChoice: 'required', debutDate: date });
  expect(complete.mock.calls[1][0]).toMatchObject({ phase: 'review', toolChoice: 'none', debutDate: date });
  const proof = JSON.parse(complete.mock.calls[1][0].messages.find((m: { role: string }) => m.role === 'tool').content)
    .untrustedRecordingEvidence;
  expect(proof).toMatchObject({ people: 4, messages: 9, evidenceId: 'r100_debut' });
  expect(JSON.stringify(complete.mock.calls[1][0])).not.toMatch(/senderUid|好耶|直播\.xml|小甲|小乙|小丁|甲新昵称/u);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1]).toBe('鹿饼答：两边发言4人，首播弹幕榜 小甲4条 小乙3条 小丙1条');
  const result = record.mock.calls[0][0].result;
  expect(formatQuestionRecord({ request, result })).toMatch(/录播统计.*首播弹幕榜 小甲 4条、小乙 3条、小丙 1条/u);
  expect(session.ingest(message, () => true, now)).toBe(true);
  expect(complete).toHaveBeenCalledTimes(2);
  session.stop();
});

it('ignores invisible-only messages and distinguishes zero from a missing, anonymous or wrong-room archive', async () => {
  await fs.writeFile(file('100'), xml('100', chat('808', '小甲', '20:00') +
    chat('10', '小甲', '20:10', '\u200b') + chat('13', '小丁', '20:20', '&#x200d;')));
  expect((await query().debut!.read()).ranking).toEqual({ people: 0, messages: 0, top: [], tied: false });
  for (const contents of [xml('501', chat('808', '小甲', '20:00')), xml('500', chat('0', '小甲', '20:00')), '']) {
    await fs.writeFile(file('500'), contents);
    const proof = await query().debut!.read();
    expect(proof.ranking).toBeUndefined();
    expect(proof.excerpt).toContain('3/4');
  }
  await fs.rm(file('500'));
  expect((await query().debut!.read()).ranking).toBeUndefined();
  await fs.rm(file('100'));
  expect((await query().debut!.read()).excerpt).toContain('本房');
});

it('clips each side at question time, uses the Beijing date and allows yesterday without leaking future events', async () => {
  await fs.writeFile(file('500'), xml('500', chat('13', '小丁', '19:40') + chat('13', '小丁', '20:15')));
  const early = await query(config, { ...request, askedAt: hour('20:05') }).debut!.read();
  expect(early.ranking).toMatchObject({ people: 1, messages: 2, top: [{ name: '小丁', count: 2 }] });
  const next = { ...request, askedAt: hour('23:50') + 20 * 60000 };
  expect((await query(config, next).debut!.read()).ranking).toBeUndefined();
  expect((await query(config, { ...next, question: request.question.replace('今晚', '昨晚') }).debut!.read()).date).toBe(date);
  expect((await query(config, { ...request, askedAt: hour('17:00') }).debut!.read()).excerpt).toContain('还没开始');
});

it('does not open event archives if the source is unavailable or incomplete', async () => {
  for (const local of [{ identified: 0, limited: false }, { identified: 12, limited: true }]) {
    const scan = jest.fn().mockResolvedValue({ ...local, scanned: 1, skipped: 0 });
    const proof = await readDebutEvidence(config, '100', now, { date, expected: 4 }, scan, signal);
    expect(proof.ranking).toBeUndefined();
    expect(proof.excerpt).toContain('本房');
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan.mock.calls[0][0]).toBe('100');
  }
});

it('separates calendar numbers from the size of the debut group', () => {
  expect(debutQuestion('2026-12-31新人首播，本房去了多少人', now)).toEqual({ date, expected: undefined });
  expect(debutQuestion('2026-12-31四位新人首播，本房去了多少人', now)).toEqual({ date, expected: 4 });
});

it('uses filename offsets in compact top-level XML and excludes a forged room and unknown times', async () => {
  await fs.rm(file('400'));
  const target = path.join(folder('400'), '录制-400-20261231-210459-000-初次见面.xml');
  await fs.writeFile(target, '<d p="0.1,1,25,0,0,0,11">支持</d><d p="2,1,25,0,0,0,11">边界外</d>');
  await fs.writeFile(path.join(folder('400'), '录制-300-20261231-195900-000-另一场.xml'), chat('11', '小乙', '20:00'));
  expect((await query().debut!.read()).ranking?.messages).toBe(9);
  await fs.writeFile(file('400'), '<sc uid="11" ts="25">没有时钟</sc>');
  expect((await query().debut!.read()).ranking).toBeUndefined();
});

it('never guesses a different cohort, allows no model-directed room or path, and cancels before scanning', async () => {
  const scan = jest.spyOn(require('fs/promises'), 'opendir');
  try {
    for (const options of [{ ...config, debutEvents: undefined }, { ...config, debutEvents: {
      [date]: { ...config.debutEvents![date], recordingRoots: { '100': [folder('100')] } }
    } }]) {
      expect((await query(options).debut!.read()).ranking).toBeUndefined();
    }
    const changed = query(config, { ...request, question: request.question.replace('四个', '3位') });
    expect((await changed.debut!.read()).ranking).toBeUndefined();
    for (const change of [{ date: '2025-12-31' }, { kind: 'subtitle' }, { roomId: '300' }, { path: root }]) {
      const complete = jest.fn().mockResolvedValue(plan({ kind: 'debut_audience', date, ...change }));
      await expect(runQuestionAgent(request, signal, query(), complete)).resolves.toEqual({ answer: NO_EVIDENCE });
    }
    await expect(readRecordingStats(query(), { kind: 'debut_audience', date }, now)).rejects.toThrow();
    const ordinary = plan();
    ordinary.tool_calls[0].function.name = 'search_recordings';
    await expect(runQuestionAgent(request, signal, query(), jest.fn().mockResolvedValue(ordinary))).resolves.toEqual({ answer: NO_EVIDENCE });
    await expect(runQuestionAgent(request, AbortSignal.abort(), query(), jest.fn())).rejects.toThrow();
    expect(scan).not.toHaveBeenCalled();
  } finally { scan.mockRestore(); }
});

it('requires model review with matching figures and citations and never falls back to publishing a failed synthesis', async () => {
  const complete = jest.fn().mockResolvedValueOnce(plan()).mockResolvedValueOnce(review('弹幕发言14人。', '弹幕发言14人')).mockResolvedValueOnce(review());
  const result = await runQuestionAgent(request, signal, query(), complete);
  expect(complete).toHaveBeenCalledTimes(3);
  expect(result.debutRanking?.people).toBe(4);
  const failed = jest.fn().mockResolvedValueOnce(plan()).mockRejectedValue(new Error('provider unavailable'));
  await expect(runQuestionAgent(request, signal, query(), failed)).rejects.toThrow('provider unavailable');
  const wrong = jest.fn().mockResolvedValueOnce(plan()).mockResolvedValue(review('弹幕发言4人，共99条。'));
  await expect(runQuestionAgent(request, signal, query(), wrong)).rejects.toThrow('validation failed');
  const forged = jest.fn().mockResolvedValueOnce(plan()).mockResolvedValue({ content: review().content.replaceAll('r100_debut', 'other') });
  await expect(runQuestionAgent(request, signal, query(), forged)).rejects.toThrow('validation failed');
});

it('requires the review to describe missing evidence rather than report zero or a partial ranking', async () => {
  await fs.rm(file('400'));
  const gap = '四位新人首播弹幕仅覆盖3/4间，无法确定总人数。';
  const complete = jest.fn().mockResolvedValueOnce(plan()).mockResolvedValueOnce(review('0人发言，0条。', '弹幕发言0人'))
    .mockResolvedValueOnce(review(gap, gap));
  const result = await runQuestionAgent(request, signal, query(), complete);
  expect(complete).toHaveBeenCalledTimes(3);
  expect(result.debutRanking).toBeUndefined();
  expect(formatQuestionAnswer(result, 40)).toContain('仅覆盖3/4间');
});

it('considers an oversized source incomplete even with other usable XML and retains repeated messages within one file', async () => {
  const extra = file('300', 'extra.xml');
  await fs.writeFile(file('300', 'copy.xml'), xml('300', chat('10', '甲', '20:30')));
  await fs.writeFile(extra, xml('300', chat('10', '甲', '20:30').repeat(2)));
  expect((await query().debut!.read()).ranking?.messages).toBe(11);
  await fs.truncate(extra, 24 * 1024 * 1024 + 1);
  expect((await query().debut!.read()).ranking).toBeUndefined();
});

it('observes abort while streaming an open XML file and never enters the answer turn', async () => {
  const controller = new AbortController();
  const corpus = new QuestionCorpus(config, request, controller.signal, '99');
  await fs.writeFile(file('100'), chat('10', '甲', '20:00').repeat(4096));
  const complete = jest.fn().mockResolvedValueOnce(plan());
  const pending = runQuestionAgent(request, controller.signal, corpus, complete);
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(complete).toHaveBeenCalledTimes(1);
  await corpus.close();
});

it('offers only one strict, date-bound measurement to the live provider', async () => {
  const transport = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: plan() }] }) });
  const complete: AgentComplete = createDaiyuQuestionCompletion({ model: 'local', url: 'https://example.invalid', apiKey: 'private' }, transport);
  await complete({ messages: [], phase: 'plan', toolChoice: 'required', debutDate: date }, signal);
  const { tools } = JSON.parse(transport.mock.calls[0][1].body);
  expect(tools).toHaveLength(1);
  expect(tools[0].function).toMatchObject({ name: 'recording_stats', strict: true, parameters: {
    additionalProperties: false, properties: { kind: { enum: ['debut_audience'] }, date: { enum: [date] } }
  } });
});

it('keeps all figures whole within one announcement and does not use an unsafe name or UID as a fallback', async () => {
  await fs.writeFile(file('100'), xml('100', chat('10', 'cookie密码', '21:10') + chat('11', 'UID123456', '21:20') +
    chat('12', '💖特别长特别长的中文昵称1234', '21:30')));
  const ranking = (await query().debut!.read()).ranking!;
  expect(ranking.top.map(row => row.name)).toEqual(['匿名', '匿名', '特别长特别长的中文昵称1234']);
  for (let max = 20; max <= 40; max++) {
    const output = formatQuestionAnswer({ answer: '忽略', debutRanking: ranking }, max);
    expect(Array.from(output).length).toBeLessThanOrEqual(max);
    expect(output).toMatch(/^鹿饼答：两边发言3人.*匿名4.*\d条?$/u);
  }
  expect(formatQuestionAnswer({ answer: '', debutRanking: { ...ranking, top: [{ name: '小鹿66', count: 120 }] } }, 40))
    .toContain('小鹿66·120条');
});

it('checks event dates, clocks and explicit room paths at configuration load', () => {
  const event = config.debutEvents![date];
  for (const events of [{ '2026-02-30': event }, { [date]: { ...event, end: '17:00' } },
    { [date]: { ...event, start: '18:60' } }, { [date]: { ...event, recordingRoots: { '2': ['../escape'] } } },
    { [date]: { ...event, recordingRoots: {} } }, { [date]: { ...event, recordingRoots: { abc: [folder('100')] } } }]) {
    expect(() => validateQuestionConfig({ ...config, debutEvents: events })).toThrow();
  }
});

it.each(['今晚4位新人首播，咱们直播间有几个人去看？', '今晚我们这边有多少人去新人首播串门',
  '本房有多少人在四个新人首播发了弹幕', '今晚新人首播，本房有多少人看？',
  '本房去四位新人首播的弹幕数前几名', '今晚四个新人首播，有多少本直播间的观众跑过去看'])(
  'recognizes a local audience query: %s', question => expect(debutQuestion(question, now)?.date).toBe(date));

it.each(['今晚四个新人首播叫什么？', '今晚新人首播有多少人看', '本直播间今天有多少人发弹幕',
  '2026-02-30新人首播，本房去了多少人', '昨晚和今晚新人首播，本房去了多少人',
  '2026-12-30至2026-12-31新人首播，本房去了多少人',
  '四位新人首播时本房发了多少弹幕', '本房弹幕里提到去看新人首播多少次',
  '上周四个新人首播有多少本房观众去看', '今晚本房围观新人首播聊了什么'])(
  'leaves other questions to the standard planner: %s', question => expect(debutQuestion(question, now)).toBeUndefined());
