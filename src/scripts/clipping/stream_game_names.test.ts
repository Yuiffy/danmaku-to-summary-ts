const { parseNameReview, repairRejectedBossNames } = require('./stream_game_names');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
describe('game chapter names from literal original frames', () => {
  const chapter = { proposedTitle: '接肢葛瑞克战' }, frames = [{ index: 1, time: 123 }];
  const row = { supported: true, reason: 'Original Boss health bar spells the name',
    label: '接肢 葛瑞克', kind: 'boss', frameIndex: 1, activity: 'gameplay' };
  const parse = (value: any) => parseNameReview({ text: JSON.stringify(value) }, chapter, frames);
  test('a visible literal name may recover a subtitle-downgraded title', () => {
    expect(parse(row)).toMatchObject({ supported: true, label: '接肢 葛瑞克' });
    expect(parse({ supported: false, reason: 'A distant enemy has no readable label' }).supported).toBe(false);
  });
  test('a guess, unrelated label, replay or unknown frame cannot ground a name', () => {
    for (const patch of [{ label: '熔炉骑士' }, { label: '' }, { frameIndex: 2 }, { activity: 'watching_game' }, { kind: 'character' }]) {
      expect(() => parse({ ...row, ...patch })).toThrow(/literal visible label/);
    }
  });
  test('a visible canonical name replaces an ungrounded nickname without adding claims', () => {
    const canonical = { ...row, label: '英雄石像鬼', correctedTitle: '英雄石像鬼' };
    expect(parseNameReview({ text: JSON.stringify(canonical) }, { proposedTitle: '双石像鬼战斗' }, frames))
      .toMatchObject({ supported: true, correctedTitle: '英雄石像鬼' });
    for (const correctedTitle of ['双石像鬼', '击败英雄石像鬼', '']) {
      expect(() => parseNameReview({ text: JSON.stringify({ ...canonical, correctedTitle }) },
        { proposedTitle: '双石像鬼战斗' }, frames)).toThrow(/literal visible label/);
    }
    expect(() => parse({ ...canonical, activity: 'watching_game' })).toThrow(/literal visible label/);
  });
  test('a rejected transcript-backed boss name can be corrected after its copy repair was used', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-rejected-name-'));
    try {
      const oldCopy = { policyVersion: 2, newCopy: { title: '长虹', description: '讨论为何要交战。' } };
      const chapter = { start: 20, kind: 'boss', ...oldCopy.newCopy, nameEvidence: '长虹', editorialRevision: oldCopy };
      const approved = { ...chapter, start: 40 };
      const event = { gameId: 'game', end: 60, chapters: [chapter, approved], verification: { decision: 'uncertain',
        chapterReviews: [{ index: 1, supported: false }, { index: 2, supported: true }] } };
      const nameRequest = jest.fn(async () => ({ text: JSON.stringify({ ...row, label: '雷枪·长鸿', correctedTitle: '雷枪·长鸿' }) }));
      const options = { config: {}, mediaPath: 'original.flv', nameRequest,
        extract: async (args: string[]) => fs.writeFileSync(args.at(-1), Buffer.alloc(2048)) };
      const repair = () => repairRejectedBossNames(event, { source: { mediaPath: options.mediaPath } }, options,
        { games: [{ id: 'game', name: '游戏' }] }, { directory }, {});
      expect(await repair()).toBe(true);
      expect(event.chapters[0]).toMatchObject({ title: '雷枪·长鸿', nameEvidence: '雷枪·长鸿', nameEvidenceSource: 'original_frame',
        description: oldCopy.newCopy.description, previousEditorialRevision: oldCopy,
        frameNameEvidence: { phaseStart: 20, phaseEnd: 40, selectedFrameIndex: 1 } });
      expect(event.chapters[0].editorialRevision).toBeUndefined();
      expect(event.chapters[1]).toBe(approved);
      expect(event.verification.decision).toBe('uncertain');
      expect(await repair()).toBe(false);
      expect(nameRequest).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});
