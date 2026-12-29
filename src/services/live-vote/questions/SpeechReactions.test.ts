import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { runQuestionAgent } from './QuestionAgent';
import { QuestionCorpus } from './QuestionCorpus';
import { formatQuestionAnswer, NO_EVIDENCE } from './QuestionPolicy';
import { readRecordingStats } from './QuestionTools';
import { isSpeechReaction, nearbySpeech, reactionWindow } from './SpeechReactions';

const askedAt = Date.parse('2026-12-03T00:05:00+08:00');
const roomId = '25788785';
const request = { roomId, uid: '1', askedAt, question: '岁己最近说藏话的记录给出来' };
const range = { fromDate: '2026-11-20', toDate: '2026-12-03', days: 14 };
const signal = new AbortController().signal;
let root: string;
beforeAll(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-reactions-')); });
afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

it.each([request.question, '岁己最近说脏话的记录', '统计近期说的藏话（脏话）', '最近说了几次“藏话”？'])(
  'interprets %s as reactions in the last two weeks', text => expect(reactionWindow(text, askedAt)).toEqual(range));
it('keeps explicit periods within the archive budget', () => {
  expect(reactionWindow('近7天说了几次藏话', askedAt)?.fromDate).toBe('2026-11-27');
  expect(reactionWindow('本月脏话次数', askedAt)?.fromDate).toBe('2026-12-01');
  expect(reactionWindow('最近31天脏话记录', askedAt)?.days).toBe(31);
});
it.each(['最近说藏语的记录', '统计最近用藏话翻译的记录', '统计最近弹幕里“说藏话了”出现几次',
  '最近60天脏话记录', '最近3场说了几次脏话', '昨天说藏话的记录', '最近一次说藏话是什么时候'])(
  'leaves other scopes to planning: %s', text => expect(reactionWindow(text, askedAt)).toBeUndefined());
it.each(['说藏话了', '又说脏话了[委屈]', '主播你怎么说脏话？', '小岁又说藏话啦', '硕藏话了', '怎么讲藏话了'])(
  'matches an audience alert: %s', text => expect(isSpeechReaction(text)).toBe(true));
it.each(['不要说藏话', '没有说脏话了', '弹幕都在说脏话了', '说藏语了', '怎么到你这成了脏话',
  '栞栞说脏话了', '昨天又说脏话了', '谁会求你说脏话去', '他说脏话了'])(
  'rejects ambiguous or unrelated mentions: %s', text => expect(isSpeechReaction(text)).toBe(false));
it('requires an eligible nearby cue and does not match discussion or later speech', () => {
  const rows = [{ seconds: 4, text: '我操' }, { seconds: 22, text: '他妈妈说' }, { seconds: 31, text: '卧槽' }];
  expect(nearbySpeech(rows, 30)).toBe(-1);
  expect(nearbySpeech(rows, 29)).toBe(0);
});

const corpus = (id = roomId) => new QuestionCorpus({ enabled: true, providerConfigPath: path.join(root, 'provider.json'),
  recordingRoots: { [id]: [root] } }, { ...request, roomId: id }, signal, '99');
const args = { fromDate: range.fromDate, toDate: range.toDate, kind: 'speech_reactions', terms: [], gapSeconds: 30 };
const plan = { content: null, tool_calls: [{ type: 'function', id: 'reaction',
  function: { name: 'recording_stats', arguments: JSON.stringify(args) } }] };
const reactionData = (messages: Array<{ role: string; content: string }>) =>
  JSON.parse(messages.find(m => m.role === 'tool')!.content).untrustedRecordingEvidence;
const msg = (time: number, text: string, uid = 2) => `<d p="${time},1,25,1,1,0,${uid}">${text}</d>`;
it('does not use Sui slang for another room', async () => {
  const data = corpus('123');
  await expect(readRecordingStats(data, args, askedAt)).rejects.toThrow('unavailable in this room');
  await data.close();
});
it('validates dates, options and read limits before scanning reaction records', async () => {
  const speechReactions = jest.fn();
  for (const change of [{ fromDate: '2026-11-01' }, { toDate: '2026-12-04' }, { terms: ['脏话'] },
    { gapSeconds: 60 }, { path: 'invalid' }, { toDate: '2026-11-31' }]) {
    await expect(readRecordingStats({ speechReactions }, { ...args, ...change }, askedAt)).rejects.toThrow();
  }
  expect(speechReactions).not.toHaveBeenCalled();
});
it('lets the model report insufficient evidence instead of claiming zero occurrences', async () => {
  const data = corpus();
  const complete = jest.fn().mockResolvedValueOnce(plan).mockResolvedValueOnce({
    content: JSON.stringify({ action: 'insufficient', rankedEvidenceIds: [] })
  });
  const result = await runQuestionAgent(request, signal, data, complete);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(reactionData(complete.mock.calls[1][0].messages)).toMatchObject({
    kind: 'speech_reactions', alerts: 0, limited: true, notice: expect.stringContaining('不证明本人')
  });
  expect(result.answer).toBe(NO_EVIDENCE);
  expect(result.source).toBeUndefined();
  await data.close();
});
it('counts all alerts across months, merges aliases in each recording and cites only matching sidecars', async () => {
  const nov = path.join(root, '2026-11-30'), dec = path.join(root, '2026-12-03');
  await fs.mkdir(nov); await fs.mkdir(dec);
  const older = path.join(nov, '录制-25788785-20261130-200000-000-older');
  const current = path.join(dec, '录制-25788785-20261203-000000-000-current');
  const chat = Array.from({ length: 13 }, (_, i) => msg(40 * i + 50, '说藏话了')).join('');
  await fs.writeFile(older + '.xml', chat);
  await fs.writeFile(older + '-copy.xml', chat);
  await fs.writeFile(current + '.xml', msg(50, '说藏话了') + msg(80, '又说脏话了') + msg(95, '说藏话了') +
    msg(126, '说脏话了') + msg(160, '@鹿饼 说藏话了') + msg(200, '说藏话了', 99) + msg(250, '别说脏话') + msg(301, '说藏话了'));
  await fs.writeFile(current + '.srt', '1\n00:00:37,000 --> 00:00:39,000\n我去你大爷的\n');
  await fs.writeFile(current + '-other.srt', '1\n00:02:00,000 --> 00:02:01,000\n我靠\n');
  const complete = jest.fn().mockResolvedValueOnce(plan).mockImplementationOnce(async ({ messages }) => {
    const summary = reactionData(messages);
    expect(summary).toMatchObject({ alerts: 17, groups: 15, paired: 1, fromDate: range.fromDate, toDate: range.toDate });
    const ids = summary.examples.flatMap((e: any) => e.subtitle ?
      [e.chat.evidenceId, e.subtitle.evidenceId] : [e.chat.evidenceId]);
    return { content: JSON.stringify({ action: 'answer', certainty: 'supported', rankedEvidenceIds: ids, evidenceIds: ids,
      answer: '观众提醒17条，合并为15组，其中1组有疑似字幕，不能认定是本人或实际次数。',
      shortAnswer: '观众提醒15组，字幕疑似1组，例00:02:06' }) };
  });
  const data = corpus();
  const result = await runQuestionAgent(request, signal, data, complete);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(result.answer).toMatch(/提醒17条.*15组.*其中1组/u);
  expect(result.source).toMatchObject({ roomId, time: '00:02:06', kind: 'danmaku' });
  expect(result.clues?.map(c => c.time)).toEqual(['00:02:06', '00:00:50', '00:00:37', '00:08:50']);
  expect(formatQuestionAnswer(result, 40)).toMatch(/提醒15组.*疑似1组.*00:02:06$/u);
  await data.close();
});
