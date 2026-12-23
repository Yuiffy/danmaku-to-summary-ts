import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { RecordingEvidence } from './RecordingEvidence';
import { QuestionCorpus } from './QuestionCorpus';
import { runQuestionAgent } from './QuestionAgent';
import { formatQuestionAnswer, parseLiveQuestion } from './QuestionPolicy';

let root: string;
const now = Date.parse('2026-10-18T00:03:00+08:00');
const signal = () => new AbortController().signal;
beforeEach(async () => { jest.useFakeTimers().setSystemTime(now); root = await fs.mkdtemp(path.join(os.tmpdir(), 'recent-recording-')); });
afterEach(async () => { jest.useRealTimers(); await fs.rm(root, { recursive: true, force: true }); });

async function recording(room = '100') {
  const base = path.join(root, `录制-${room}-20261017-235300-123-title`);
  await fs.writeFile(base + '.flv', 'media');
  await fs.utimes(base + '.flv', new Date(now), new Date(now));
  await fs.writeFile(base + '.live.srt', '1\n00:01:00,000 --> 00:01:02,000\n过早的内容\n\n2\n00:07:00,000 --> 00:07:02,000\n刚才唱歌\n');
  await fs.writeFile(base + '.xml', '<i><d p="550,1,25,1,1,0,22">观众说好听</d><d p="551,1,25,1,1,0,99">机器人回复</d></i>');
  return base;
}

it('anchors recent minutes to the active recording across midnight and keeps room/kind attribution', async () => {
  await recording(); await recording('200');
  const config = { enabled: true, providerConfigPath: path.join(root, 'provider.json'), recordingRoots: { '100': [root] } };
  const corpus = new QuestionCorpus(config, { roomId: '100', question: '总结最近5分钟', askedAt: now }, signal(), '99');
  const result = await corpus.recent({ minutes: 5 });
  expect(result.hits.map(hit => hit.excerpt)).toEqual(['刚才唱歌', '观众说好听']);
  expect(result.hits.every(hit => hit.roomId === '100')).toBe(true);
  expect(result.coverage).toEqual([expect.objectContaining({ roomId: '100', subtitleLagS: 180, window: expect.objectContaining({ from: 300, to: 600 }) })]);
  expect(corpus.clue(result.hits[0].evidenceId)).toMatchObject({ kind: 'subtitle', excerpt: '刚才唱歌' });
  expect(corpus.context({ evidenceId: result.hits[1].evidenceId })).toMatchObject({ hit: { kind: 'danmaku' } });
});

it('does not substitute old subtitles for current audio, refuses extra arguments and honors cancellation', async () => {
  const base = await recording();
  // The model can take time to plan while the recording continues to grow.
  jest.setSystemTime(now + 20000);
  await fs.utimes(base + '.flv', new Date(now + 20000), new Date(now + 20000));
  await fs.writeFile(base + '.live.srt', '1\n00:01:00,000 --> 00:01:02,000\n旧内容\n');
  const controller = new AbortController();
  const evidence = new RecordingEvidence([root], controller.signal, { roomId: '100', askedAt: now });
  const result = await evidence.recent({ minutes: 5 });
  expect(result.hits.every(hit => hit.kind === 'danmaku')).toBe(true);
  expect(result.subtitleLagS).toBe(540);
  await expect(evidence.recent({ minutes: 5, path: root })).rejects.toThrow();
  await expect(evidence.recent({ minutes: 60 })).rejects.toThrow();
  controller.abort();
  await expect(evidence.recent({ minutes: 5 })).rejects.toThrow('cancelled');
});

it('reports no active recording instead of reading a completed stream as live', async () => {
  const base = await recording();
  await fs.utimes(base + '.flv', new Date(now - 120000), new Date(now - 120000));
  const result = await new RecordingEvidence([root], signal(), { roomId: '100', askedAt: now }).recent({ minutes: 10 });
  expect(result).toMatchObject({ hits: [], limited: true, status: 'no_active_recording' });
});

it('grounds a bare opinion in delayed live subtitles and the last pre-question chat across midnight', async () => {
  const base = await recording();
  await fs.writeFile(base + '.live.srt', '1\n00:04:00,000 --> 00:04:02,000\nFace ID\n\n2\n00:08:40,000 --> 00:08:42,000\n为什么是五小时\n');
  const busy = Array.from({ length: 100 }, (_, n) => `<d p="${310 + n},1,25,1,1,0,22">[哈哈]</d>`).join('');
  await fs.writeFile(base + '.xml', `<i>${busy}<d p="599,1,25,1,1,0,22">GPT五小时额度</d>
    <d p="600,1,25,1,1,0,23">@鹿饼 你来评价</d><d p="601,1,25,1,1,0,22">后续话题</d></i>`);
  const request = { roomId: '100', uid: '23', question: parseLiveQuestion('@鹿饼 你来评价')!, askedAt: now };
  const config = { enabled: true, providerConfigPath: path.join(root, 'provider.json'), recordingRoots: { '100': [root] } };
  const controller = signal();
  const corpus = new QuestionCorpus(config, request, controller);
  const answer = await runQuestionAgent(request, controller, corpus, async input => {
    const { hits, coverage } = JSON.parse(input.messages[1].content!);
    expect(coverage[0].subtitleLagS).toBe(80);
    expect(hits).toHaveLength(49);
    expect(JSON.stringify(hits)).not.toMatch(/Face ID|后续话题|你来评价|senderUid/u);
    expect(hits.slice(-2)).toMatchObject([{ kind: 'subtitle', excerpt: '为什么是五小时' }, { kind: 'danmaku', excerpt: 'GPT五小时额度' }]);
    const ids = [hits.at(-2).evidenceId, hits.at(-1).evidenceId];
    return { content: JSON.stringify({ action: 'answer', rankedEvidenceIds: ids, evidenceIds: ids, certainty: 'supported',
      answer: '五小时一轮，写到一半没额度最扫兴。', shortAnswer: '五小时一轮，写到一半断粮最扫兴' }) };
  });
  expect(answer.clues?.map(item => item.kind)).toEqual(['subtitle', 'danmaku']);
  expect(formatQuestionAnswer(answer, 40)).toContain('五小时');
  await corpus.close();
});
