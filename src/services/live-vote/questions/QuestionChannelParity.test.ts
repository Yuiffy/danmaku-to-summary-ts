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
  for (const date of ['2026_01_11', '2026_01_13']) {
    const dir = path.join(questions.recordingRoots['100'][0], date);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, date + '_00_00_00_test.asr_meta.json'), '{"mediaDurationSeconds":90}');
    await fs.writeFile(path.join(dir, 'a.srt'), '1\n00:00:00,000 --> 00:00:01,000\n新年快乐');
  }
  await updateRecordingFts(questions.lexical, '100', questions.recordingRoots['100'], signal, undefined, undefined, Date.now() + 60000);
});
afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

it.each([
  ['岁己今年播了多久', '录播覆盖0小时3分0秒', '截至提问时'],
  ['岁己上个月平均每天播了多久', '有录播的日子日均覆盖0小时1分30秒', '覆盖2个自然日'],
  ['上个月岁己哪天播得最久', '2026-01-11录播覆盖0小时1分30秒', '2天并列'],
  ['近30天岁己有多少条字幕', '索引内字幕2条', '按录制归档日统计'],
  ['岁己去年播了多久', '没有足够的可核实记录', '无法统计']
])('all three channels ground %s without paying for media classification or generation', async (text, summary, detail) => {
  const runtime = fixture(), trace = jest.fn(), transport = jest.fn(), media = jest.fn(), context = jest.fn();
  const live = { roomId: '100', uid: 'u', askedAt: createdAt, question: text };
  const evidence = new QuestionCorpus(runtime.questions, live, signal);
  const result = await runQuestionAgent(live, signal, evidence, transport);
  await evidence.close();
  expect(result.answer).toContain(summary);
  expect(result.answer).toContain(detail);
  expect(result.answer).not.toContain('资料不全');
  expect(Array.from(result.shortAnswer || '').length).toBeLessThanOrEqual(40);
  const qq = createQQAnswerer(settings, createQQKnowledge(runtime, config), transport, trace, media);
  await expect(qq({ ...request, text }, signal)).resolves.toBe(result.answer);
  expect(trace).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ modelCalls: 0,
    tools: [expect.objectContaining({ name: 'recording_metrics', status: 'ok' })] }));
  const comment = { ...event, text: '@鹿饼Shikamochi ' + text };
  const questions = createQuestionReadFactory(runtime, config)(comment, signal);
  const close = jest.spyOn(questions, 'close');
  const answer = createCommentAnswerer(settings, transport, context, undefined, undefined, () => ({ questions }));
  await expect(answer(comment.text, signal, comment)).resolves.toEqual({ reply: result.answer, tokens: 1 });
  expect(close).toHaveBeenCalledTimes(1);
  expect(context).not.toHaveBeenCalled();
  expect(media).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('keeps comparisons and disallowed room names out of the default-room shortcut', async () => {
  const text = '小白今年直播时长';
  const factory = createQuestionReadFactory(fixture(), config);
  const session = factory({ text, createdAt }, signal);
  expect(session.directMetric).toBeUndefined();
  for (const name of ['recording_metrics', 'recording_stats']) {
    await expect(session.tools.find(t => t.name === name)!.execute({})).rejects.toThrow('scope');
  }
  await session.close();
  const qq = createQQKnowledge(fixture(), { ...config, allConfiguredRooms: true });
  const other = qq({ ...request, text }, signal);
  expect(other.directMetric?.named).toBe(true);
  await expect(other.directMetric!.run()).resolves.toMatchObject({ answer: expect.stringContaining('无法统计') });
  await other.close();
  const comparison = qq({ ...request, text: '小白和岁己今年直播时长' }, signal);
  expect(comparison.directMetric).toBeUndefined();
  await comparison.close();
});

it('keeps a video date or quoted message in context and closes the session on early failure', async () => {
  const runtime = fixture(), text = '岁己昨天播了多久';
  const questions = createQuestionReadFactory(runtime, config)({ text, createdAt }, signal);
  const direct = jest.spyOn(questions.directMetric!, 'run'), close = jest.spyOn(questions, 'close');
  const context = jest.fn().mockRejectedValue(new Error('context unavailable'));
  const comment = createCommentAnswerer(settings, jest.fn(), context, undefined, undefined, () => ({ questions }));
  await expect(comment(text, signal, { ...event, type: 1, text })).rejects.toThrow('context unavailable');
  expect(close).toHaveBeenCalledTimes(1);
  const quoted = createQQKnowledge(runtime, config)({ ...request, text }, signal);
  const shortcut = jest.spyOn(quoted.directMetric!, 'run');
  const transport = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ choices: [{ finish_reason: 'stop',
    message: { content: JSON.stringify({ answer: '请确认引用所指的场次。', basis: 'general', evidenceIds: [] }) } }] }) });
  const qq = createQQAnswerer(settings, () => quoted, transport);
  await expect(qq({ ...request, text, quoteText: '讨论另外一位主播' }, signal)).resolves.toContain('确认引用');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(shortcut).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
});

it('accepts a real recording_metrics citation in the normal QQ tool loop', async () => {
  const text = '岁己今年每个月的直播时长分别是多少？';
  const args = { fromDate: '2026-01-01', toDate: '2026-02-01', groupBy: 'month', metrics: ['media'], terms: [] };
  const response = (message: unknown, finish_reason: string) => ({ ok: true, json: async () => ({ choices: [{ message, finish_reason }] }) });
  const transport = jest.fn()
    .mockResolvedValueOnce(response({ tool_calls: [{ id: 'call', type: 'function',
      function: { name: 'recording_metrics', arguments: JSON.stringify(args) } }] }, 'tool_calls'))
    .mockResolvedValueOnce(response({ content: JSON.stringify({ answer: '一月录播覆盖3分钟，二月资料不足。',
      basis: 'evidence', evidenceIds: ['r100_metrics0'] }) }, 'stop'));
  const qq = createQQAnswerer(settings, createQQKnowledge(fixture(), config), transport);
  await expect(qq({ ...request, text }, signal)).resolves.toContain('一月录播覆盖3分钟');
  expect(transport.mock.calls[1][1].body).toContain('r100_metrics0');
  expect(transport.mock.calls[1][1].body).not.toContain(root);
});
