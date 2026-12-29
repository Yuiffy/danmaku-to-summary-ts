import { createQQKnowledge } from '../../qqbot/QQKnowledge';
import { speechTerms } from './EvidenceRanking';
import { streamerKnowledge } from './StreamerKnowledge';

test('QQ plans separate recording lookups for Sui equipment without treating audience guesses as facts', async () => {
  const roomId = '25788785', text = '岁己笔记本型号和电脑椅型号';
  const create = createQQKnowledge({ questions: { enabled: true, providerConfigPath: 'unused',
    lexical: { enabled: true, directory: 'unused' }, recordingRoots: { [roomId]: ['25788785_岁己SUI'] } } },
    { roomId, collaborationRooms: [] });
  const session = create({ text, createdAt: Date.now() }, new AbortController().signal);
  expect(session.scope).toContain('我是y七零零零x');
  expect(session.scope).toContain('有人问我椅子');
  expect(session.scope).toContain('弹幕“OC1”，仅作猜测');
  await session.close();
  expect(streamerKnowledge(['100'], text)).toBe('');
  expect(streamerKnowledge([roomId], '笔记本型号')).not.toContain('OC1');
  expect(streamerKnowledge([roomId], '今天播什么')).not.toContain('检索线索');
});

test('spoken model digits expand subtitle recall while preserving exact searches', () => {
  expect(speechTerms(['Y7000X'], '笔记本型号')).toEqual(['Y7000X', 'y七零零零x']);
  expect(speechTerms(['Y7000X'], '逐字查笔记本型号')).toEqual(['Y7000X']);
});
