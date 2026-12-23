import { runQuestionAgent } from './QuestionAgent';
import { isLiveOpinion } from './QuestionConversation';
import { formatQuestionAnswer } from './QuestionPolicy';
import { RecordingEvidence } from './RecordingEvidence';
import { sampleRecent } from './RecentRecording';

const request = { roomId: '100', uid: '10', question: '你来评价' };
const signal = new AbortController().signal;
const current = { kind: 'danmaku' as const, roomId: '100', time: '00:32:26', date: '2026-12-20',
  excerpt: '开了 pro 之后没考虑过 5 小时', evidenceId: 'live', context: [] };
const old = { ...current, kind: 'highlight' as const, date: '2026-12-19', excerpt: 'Face ID', evidenceId: 'old' };
function corpus() {
  const evidence = new RecordingEvidence([], signal);
  jest.spyOn(evidence, 'recent').mockResolvedValue({ hits: [current], limited: true });
  jest.spyOn(evidence, 'citation').mockImplementation(id => id === 'live' ? current : old);
  jest.spyOn(evidence, 'clue').mockImplementation(id => id === 'live' ? current : old);
  jest.spyOn(evidence, 'search');
  jest.spyOn(evidence, 'list');
  return evidence;
}
const reply = (id: string) => ({ content: JSON.stringify({ action: 'answer', certainty: 'supported',
  rankedEvidenceIds: [id], evidenceIds: [id], answer: '看弹幕，五小时一轮可真考验作息。', shortAnswer: '看弹幕，五小时一轮真考验作息' }) });

it.each(['你来评价', '你来评价下刚才直播聊的内容', '评价一下', '请锐评一下！', '你怎么看？',
  '这事你怎么看', '刚才说的你怎么想', '点评一下这个话题吧', '你来说两句', '你对这件事有什么看法'])(
  'recognizes an implicit current subject in %s', question => expect(isLiveOpinion(question)).toBe(true));
it.each(['评价一下昨天聊的Face ID', '你来评价一下主播', '你怎么看AI五小时额度', '你怎么看上次直播',
  '说两句晚安', '评价下我', '找三个吐槽素材', '总结最近5分钟', '以前怎么评价这事', '这个月直播内容你怎么看'])(
  'leaves explicit or unrelated requests to the planner: %s', question => expect(isLiveOpinion(question)).toBe(false));

it('only reviews the current room and rejects even registered IDs outside the returned window', async () => {
  const evidence = corpus();
  jest.mocked(evidence.recent).mockResolvedValue({ hits: [current, old, { ...current, roomId: '200', excerpt: '别的房间' }], limited: true });
  const complete = jest.fn().mockResolvedValueOnce(reply('old')).mockResolvedValueOnce(reply('live'));
  const result = await runQuestionAgent(request, signal, evidence, complete);
  expect(evidence.recent).toHaveBeenCalledWith({ minutes: 5 });
  expect(complete).toHaveBeenCalledTimes(2);
  const input = complete.mock.calls[0][0];
  expect(input).toMatchObject({ phase: 'review', toolChoice: 'none' });
  expect(input.messages[1].content).toContain(current.excerpt);
  expect(input.messages[1].content).not.toMatch(/Face ID|别的房间/u);
  expect(result.clues).toEqual([current]);
  expect(formatQuestionAnswer(result, 30)).toContain('五小时');
  expect(evidence.search).not.toHaveBeenCalled();
  expect(evidence.list).not.toHaveBeenCalled();
});

it('asks for a keyword without planning when no recording is active', async () => {
  const complete = jest.fn();
  const result = await runQuestionAgent(request, signal, new RecordingEvidence([], signal), complete);
  expect(result.answer).toContain('关键词');
  expect(complete).not.toHaveBeenCalled();
});

it('does not replace a dated request with the current conversation', async () => {
  const evidence = corpus();
  const complete = jest.fn().mockResolvedValueOnce({ content: null, tool_calls: [
    { type: 'function', id: 'call_1', function: { name: 'search_recordings',
      arguments: JSON.stringify({ terms: ['Face ID'], kind: 'subtitle', date: '2026-12-19' }) } }
  ] }).mockResolvedValue({ content: JSON.stringify({ action: 'insufficient', rankedEvidenceIds: [] }) });
  jest.mocked(evidence.search).mockResolvedValue({ hits: [], limited: false });
  await runQuestionAgent({ ...request, question: '评价一下昨天聊的Face ID' }, signal, evidence, complete);
  expect(evidence.recent).not.toHaveBeenCalled();
  expect(evidence.search).toHaveBeenCalledWith(expect.objectContaining({ date: '2026-12-19' }));
});

it('stops before review if the room is disabled during retrieval', async () => {
  const controller = new AbortController();
  const evidence = corpus();
  jest.mocked(evidence.recent).mockImplementation(async () => {
    controller.abort();
    return { hits: [current], limited: false };
  });
  const complete = jest.fn();
  await expect(runQuestionAgent(request, controller.signal, evidence, complete)).rejects.toThrow();
  expect(complete).not.toHaveBeenCalled();
});

it.each([{ action: 'insufficient', rankedEvidenceIds: [] }, { action: 'general', answer: 'Face ID', shortAnswer: 'Face ID' },
  { action: 'tool', rankedEvidenceIds: [], tool: { name: 'list_recordings', arguments: {} } }])(
  'never falls back to archives or general chat on $action', async decision => {
    const evidence = corpus();
    const complete = jest.fn().mockResolvedValue({ content: JSON.stringify(decision) });
    const result = await runQuestionAgent(request, signal, evidence, complete);
    expect(result.answer).toContain('关键词');
    expect(complete.mock.calls.length).toBeLessThanOrEqual(2);
    expect(evidence.list).not.toHaveBeenCalled();
    expect(evidence.search).not.toHaveBeenCalled();
  });

it('keeps the last eight messages and prefers conversation to repeated emotes in earlier samples', () => {
  const cues = Array.from({ length: 128 }, (_, i) => ({ text: i === 1 ? '五小时是为了调峰吗' : '[哈哈]' }));
  const indices = cues.map((_, i) => i);
  const sample = sampleRecent(indices, cues, true);
  expect(sample[0]).toBe(1);
  expect(sample.slice(-8)).toEqual(indices.slice(-8));
  expect(new Set(sample).size).toBe(48);
  expect(sampleRecent(indices, cues, false)[0]).toBe(0);
});
