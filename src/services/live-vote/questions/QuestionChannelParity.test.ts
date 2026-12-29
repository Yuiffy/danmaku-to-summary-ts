import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { runQuestionAgent } from './QuestionAgent';
import { QuestionCorpus } from './QuestionCorpus';
import { createQuestionReadFactory } from './QuestionReadTools';
import { updateRecordingFts } from './RecordingFtsMaintenance';
import { createQQAnswerer } from '../../qqbot/QQAgent';
import { createQQKnowledge } from '../../qqbot/QQKnowledge';
import { createCommentAnswerer } from '../../bilibili/comment-replies/CommentAgent';

const settings = { url: 'https://provider.invalid', apiKey: 'private-test-key' };
const config = { roomId: '100', runtimeConfigPath: '', collaborationRooms: [] };
const createdAt = Date.parse('2026-02-01T01:00:00+08:00');
const request = { key: 'group-message', user: 'user', scope: 'group' as const, targetId: 'group', msgId: 'message', createdAt };
const event = { key: '17:1:2', uid: '1', oid: '1', root: '2', parent: '2', type: 17, createdAt };
const signal = new AbortController().signal;
let root: string;
function fixture() {
  return { questions: { enabled: true, providerConfigPath: '', lexical: { enabled: true, directory: path.join(root, 'index') },
    recordingRoots: { '100': [path.join(root, '100_岁己SUI')], '200': [path.join(root, '200_小白')] } } };
}
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-parity-'));
  const { questions } = fixture();
  for (const date of ['2025_12_01', '2026_01_11', '2026_01_13']) {
    const dir = path.join(questions.recordingRoots['100'][0], date);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, date + '_00_00_00_test.asr_meta.json'), '{"mediaDurationSeconds":90}');
    await fs.writeFile(path.join(dir, 'a.srt'), '1\n00:00:00,000 --> 00:00:01,000\n新年快乐');
  }
  await updateRecordingFts(questions.lexical, '100', questions.recordingRoots['100'], signal, undefined, undefined, Date.now() + 60000);
});
afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

afterEach(() => { jest.restoreAllMocks(); });

const media = { fromDate: '2026-01-01', toDate: '2026-02-01', groupBy: 'month', metrics: ['media'], terms: [] };
const lastMonth = { ...media, toDate: '2026-01-31', groupBy: 'week' };
const evidenceIds = ['r100_metrics0'];
const tool = (args: unknown, name = 'recording_metrics') => ({ content: null, tool_calls: [
  { type: 'function', id: 'call', function: { name, arguments: JSON.stringify(args) } }
] });
const response = (message: unknown, finish_reason = 'stop') => ({ ok: true, json: async () =>
  ({ choices: [{ message, finish_reason }], usage: { total_tokens: 100 } }) });

it.each([
  { text: '岁己今年播了多久', args: media, summary: '截至提问时，录播合计覆盖三分钟。', expected: {
    total: { media: { seconds: 180, days: 2 } }, throughQuestionTime: true, hasGaps: false } },
  { text: '岁己今年直播时长对比去年直播时长，再给出每个月的直播时长', args: { ...media, fromDate: '2025-01-01' },
    summary: '去年录播覆盖一分半，今年截至提问时三分钟。', expected: {
      yearTotals: [{ year: '2025', media: { seconds: 90 } }, { year: '2026', media: { seconds: 180 } }],
      groups: expect.arrayContaining([expect.objectContaining({ period: '2025-12', media: expect.objectContaining({ seconds: 90 }) })])
    } },
  { text: '岁己上个月平均每天播了多久', args: lastMonth, summary: '只算有录播的两天，平均每天一分半。', expected: {
    total: { media: { meanSecondsPerCoveredDay: 90 } }, throughQuestionTime: false } },
  { text: '上个月岁己哪天播得最久', args: lastMonth, summary: '有两天并列，最早是1月11日，录播覆盖90秒。', expected: {
    dailyPeaks: { mediaSeconds: { date: '2026-01-11', value: 90, tiedDays: 2 } } } },
  { text: '近30天岁己有多少条字幕', args: { ...media, fromDate: '2026-01-03', groupBy: 'weekday', metrics: ['subtitle'] },
    summary: '按归档日统计，字幕索引共收录两条。', expected: { total: { subtitle: { cues: 2 } } } }
])('all channels let the model plan, inspect real evidence and write the answer for $text', async ({ text, args, summary, expected }) => {
  const runtime = fixture(), trace = jest.fn();
  const reads = jest.spyOn(QuestionCorpus.prototype, 'metrics');
  const plan = tool(args);
  const live = { roomId: '100', uid: 'u', askedAt: createdAt, question: text };
  const liveProgress = jest.fn(), qqProgress = jest.fn();
  const evidence = new QuestionCorpus(runtime.questions, live, signal, undefined, undefined, 3, liveProgress);
  const complete = jest.fn().mockResolvedValueOnce(plan).mockResolvedValueOnce({ content: JSON.stringify({
    action: 'answer', certainty: 'supported', rankedEvidenceIds: evidenceIds, evidenceIds, answer: '直播间：' + summary, shortAnswer: summary
  }) });
  try {
    await expect(runQuestionAgent(live, signal, evidence, complete)).resolves.toMatchObject({
      answer: '直播间：' + summary, shortAnswer: summary, source: { kind: 'recording-metrics' }
    });
  } finally { await evidence.close(); }
  expect(complete.mock.calls.map(([body]) => body.phase)).toEqual(['plan', 'review']);

  const qqTransport = jest.fn().mockResolvedValueOnce(response(plan, 'tool_calls')).mockResolvedValueOnce(response({
    content: JSON.stringify({ answer: '群里查到，' + summary, basis: 'evidence', evidenceIds })
  }));
  const qq = createQQAnswerer(settings, createQQKnowledge(runtime, config), qqTransport, trace);
  await expect(qq({ ...request, text }, signal, qqProgress)).resolves.toBe('群里查到，' + summary);
  expect(trace).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ modelCalls: 2,
    tools: [expect.objectContaining({ name: 'recording_metrics', status: 'ok' })] }));

  const comment = { ...event, text: '@鹿饼Shikamochi ' + text };
  const questions = createQuestionReadFactory(runtime, config)(comment, signal);
  const close = jest.spyOn(questions, 'close');
  const commentTransport = jest.fn().mockResolvedValueOnce(response(plan, 'tool_calls'))
    .mockResolvedValueOnce(response({ content: '查了下，' + summary }));
  const answer = createCommentAnswerer(settings, commentTransport, undefined, undefined, undefined, () => ({ questions }));
  await expect(answer(comment.text, signal, comment)).resolves.toEqual({ reply: '查了下，' + summary, tokens: 200 });
  expect(close).toHaveBeenCalledTimes(1);

  expect(reads.mock.calls).toEqual([[args], [args], [args]]);
  for (const [index, progress] of [liveProgress, qqProgress].entries()) {
    if (args.fromDate !== '2025-01-01') expect(progress).not.toHaveBeenCalled();
    else {
      expect(progress).toHaveBeenCalledTimes(1);
      expect(progress).toHaveBeenCalledWith({ topic: '录播时长', seconds: 20, dates: [args.fromDate, args.toDate] });
      expect(progress.mock.invocationCallOrder[0]).toBeGreaterThan(reads.mock.invocationCallOrder[index]);
      expect(progress.mock.invocationCallOrder[0]).toBeLessThan([complete, qqTransport][index].mock.invocationCallOrder[1]);
    }
  }
  for (const [index, model] of [complete, qqTransport, commentTransport].entries()) {
    expect(model).toHaveBeenCalledTimes(2);
    const [start, finish] = model.mock.invocationCallOrder;
    expect(reads.mock.invocationCallOrder[index]).toBeGreaterThan(start);
    expect(reads.mock.invocationCallOrder[index]).toBeLessThan(finish);
    const [first, second] = model.mock.calls.map(([body, options]) => model === complete ? body : JSON.parse(options.body));
    expect(JSON.stringify(first.messages)).toContain(text);
    expect(first.messages.some((m: any) => m.role === 'tool')).toBe(false);
    const message = second.messages.find((m: any) => m.role === 'tool');
    expect(message.content).not.toContain(root);
    const value = JSON.parse(message.content);
    const result = value.untrustedRecordingEvidence ?? value.untrustedEvidence?.data ?? value.untrustedEvidence;
    expect(result).toMatchObject({ fromDate: args.fromDate, toDate: args.toDate, groupBy: args.groupBy });
    expect(result.rooms[0]).toMatchObject({ evidenceId: evidenceIds[0], ...expected });
  }
});

it('limits model-selected reads to the authorized rooms and keeps missing data distinct from zero', async () => {
  const text = '小白今年直播时长';
  const session = createQuestionReadFactory(fixture(), config)({ text, createdAt }, signal);
  for (const name of ['recording_metrics', 'recording_stats']) {
    await expect(session.tools.find(t => t.name === name)!.execute(media)).rejects.toThrow('scope');
  }
  await session.close();
  const qq = createQQKnowledge(fixture(), { ...config, allConfiguredRooms: true });
  for (const question of [text, '小白和岁己今年直播时长']) {
    const other = qq({ ...request, text: question }, signal);
    const data = await other.tools.find(t => t.name === 'recording_metrics')!.execute(media) as any;
    expect(data.rooms.find((r: any) => r.roomId === '200')).toMatchObject({ total: { media: null }, limited: true });
    expect(data.rooms.length).toBe(question === text ? 1 : 2);
    await other.close();
  }
});

it('keeps the quote in the model context and closes the comment session on early failure', async () => {
  const runtime = fixture(), text = '岁己昨天播了多久';
  const reads = jest.spyOn(QuestionCorpus.prototype, 'metrics');
  const questions = createQuestionReadFactory(runtime, config)({ text, createdAt }, signal);
  const close = jest.spyOn(questions, 'close');
  const context = jest.fn().mockRejectedValue(new Error('context unavailable'));
  const comment = createCommentAnswerer(settings, jest.fn(), context, undefined, undefined, () => ({ questions }));
  await expect(comment(text, signal, { ...event, type: 1, text })).rejects.toThrow('context unavailable');
  expect(close).toHaveBeenCalledTimes(1);
  const transport = jest.fn().mockResolvedValue(response({
    content: JSON.stringify({ answer: '请确认引用所指的场次。', basis: 'general', evidenceIds: [] })
  }));
  const qq = createQQAnswerer(settings, createQQKnowledge(runtime, config), transport);
  await expect(qq({ ...request, text, quoteText: '讨论另外一位主播' }, signal)).resolves.toContain('确认引用');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0][1].body).toContain('讨论另外一位主播');
  expect(reads).not.toHaveBeenCalled();
});

it.each([
  ['岁己今年录播共多少秒', false],
  ['这个视频里提到岁己今年播了多少秒', true]
])('keeps video-specific disclosures scoped to video questions for %s', async (text, disclose) => {
  const reply = '查到今年的录播共覆盖180秒。';
  const transport = jest.fn().mockResolvedValueOnce(response(tool(media), 'tool_calls'))
    .mockResolvedValueOnce(response({ content: reply }));
  const questions = createQuestionReadFactory(fixture(), config)({ text, createdAt }, signal);
  const answer = createCommentAnswerer(settings, transport, undefined, undefined, undefined, () => ({ questions }));
  const expected = disclose ? '没获取到这个视频的字幕，我看不到视频内容。' + reply : reply;
  await expect(answer(text, signal, { ...event, type: 1, text })).resolves.toEqual({ reply: expected, tokens: 200 });
  expect(transport.mock.calls[1][1].body).toContain('r100_metrics0');
});

it('never publishes a computed word count when the synthesis turn fails', async () => {
  const text = '岁己1月11日字幕里新年快乐出现几次';
  const args = { fromDate: '2026-01-11', toDate: '2026-01-11', kind: 'subtitle', terms: ['新年快乐'], gapSeconds: 30 };
  const plan = tool(args, 'recording_stats');
  const live = { roomId: '100', uid: 'u', askedAt: createdAt, question: text };
  const corpus = new QuestionCorpus(fixture().questions, live, signal);
  const complete = jest.fn().mockResolvedValueOnce(plan).mockRejectedValue(new Error('provider failure'));
  try {
    await expect(runQuestionAgent(live, signal, corpus, complete)).rejects.toThrow('provider failure');
    const data = JSON.parse(complete.mock.calls[1][0].messages.find((m: any) => m.role === 'tool').content);
    expect(data.untrustedRecordingEvidence.rooms[0]).toMatchObject({
      ranking: [{ term: '新年快乐', occurrences: 1 }], hits: [expect.objectContaining({ evidenceId: expect.any(String) })]
    });
  } finally { await corpus.close(); }
  const transport = jest.fn().mockResolvedValueOnce(response(plan, 'tool_calls')).mockResolvedValue({ ok: false, status: 503 });
  const qq = createQQAnswerer(settings, createQQKnowledge(fixture(), config), transport);
  await expect(qq({ ...request, text }, signal)).rejects.toThrow();
  expect(transport.mock.calls[1][1].body).toContain('occurrences');
  const questions = createQuestionReadFactory(fixture(), config)({ text, createdAt }, signal);
  const close = jest.spyOn(questions, 'close');
  const commentTransport = jest.fn().mockResolvedValueOnce(response(plan, 'tool_calls')).mockResolvedValue({ ok: false });
  const comment = createCommentAnswerer(settings, commentTransport, undefined, undefined, undefined, () => ({ questions }));
  await expect(comment(text, signal, { ...event, text })).rejects.toThrow('Comment generation failed');
  expect(commentTransport.mock.calls[1][1].body).toContain('occurrences');
  expect(close).toHaveBeenCalledTimes(1);
});
