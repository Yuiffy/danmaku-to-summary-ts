import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { archiveQQLearning } from './QQLearningArchive';
import { qqDigest, qqLearningRequested, QQRequest } from './QQPolicy';

test.each(['你去学习一下', '请你学一下这个', '帮我研究一下', '这个，借鉴一下', '你把这张图学一下'])('%s requests study', text => {
  expect(qqLearningRequested({ scope: 'group', text })).toBe(true);
});
test.each(['这张图真好看', '别学习这个', '我在学习', '研究生', '学习资料在哪'])('%s does not request study', text => {
  expect(qqLearningRequested({ scope: 'group', text })).toBe(false);
});
test('archives only explicit group material and preserves text if the image is unavailable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-study-'));
  try {
    const request: QQRequest = { scope: 'group', targetId: 'private-group', msgId: 'private-id', user: 'private-user',
      createdAt: Date.parse('2026-12-28T17:00:00Z'), key: qqDigest('one'), text: '你去学习一下',
      quoteText: 'https://example.org/demo', imageInput: { urls: ['private-url'] } };
    const read = async () => JSON.parse(await fs.readFile(path.join(root, 'data/runtime/qqbot/learning/123/2026-12-29',
      request.key, 'material.json'), 'utf8'));
    const bytes = Buffer.from('pixels'), load = jest.fn(async () => [bytes]);
    expect(await archiveQQLearning(root, '123', { ...request, scope: 'c2c' }, load)).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(await archiveQQLearning(root, '123', request, load)).toBe('saved');
    const entry = await read();
    expect(entry).toMatchObject({ status: 'pending', quote: request.quoteText, files: [{ file: 'image-1.png', sha256: qqDigest(bytes) }] });
    expect(JSON.stringify(entry)).not.toContain('private-');
    request.key = qqDigest('two');
    expect(await archiveQQLearning(root, '123', request, async () => { throw Error(); })).toBe('partial');
    expect(await read()).toMatchObject({ missingImage: true, question: request.text, files: [] });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
