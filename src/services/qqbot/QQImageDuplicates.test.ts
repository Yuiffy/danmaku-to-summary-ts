import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { findQQImageDuplicates, qqImagePromptSimilarity } from './QQImageDuplicates';

const appId = '900000001';
test('compares the user request portion of image prompts', () => {
  expect(qqImagePromptSimilarity('<用户创作要求>变岁己，保持服装不变</用户创作要求>', '<用户创作要求>变成岁己，保持服装不变</用户创作要求>')).toBeGreaterThan(0.72);
  expect(qqImagePromptSimilarity('<用户创作要求>画一只猫</用户创作要求>', '<用户创作要求>生成一座城市</用户创作要求>')).toBeLessThan(0.72);
});

test('finds only completed records with the same reference hashes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-image-duplicates-'));
  try {
    const date = '2026-11-20', key = 'a'.repeat(64), source = 'b'.repeat(64), directory = path.join(root, 'data/runtime/qqbot/records', appId, date);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${key}.png`), Buffer.from('image'));
    await fs.writeFile(path.join(directory, `${key}.json`), JSON.stringify({ id: key, requestedAt: Date.parse('2026-11-20T12:00:00Z'),
      conversation: 'conversation', model: 'gpt-image-2.5-sunburst', image: { sha256: 'c'.repeat(64), sourceHashes: [source],
        prompt: '<用户创作要求>变岁己，保持服装不变</用户创作要求>' } }));
    const found = await findQQImageDuplicates(root, appId, [source], '<用户创作要求>变成岁己，保持服装不变</用户创作要求>', Date.parse('2026-11-21T12:00:00Z'));
    expect(found).toHaveLength(1);
    expect(found[0].image.file).toContain(`${key}.png`);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
