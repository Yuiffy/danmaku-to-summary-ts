import { Response } from 'node-fetch';
import sharp from 'sharp';
import { createQQAnswerer } from './QQAgent';
import { boundedQQEvidence, collectQQCitations } from './QQAgentEvidence';
import { createQQImageTools } from './QQImageTools';
import { createQQMangaSearch, qqMangaMatches, qqMangaTool } from './QQMangaSearch';
import { qqRequest } from './QQPolicy';

const at = Date.now();
const attachment = { content_type: 'image/jpeg', url: 'https://gchat.qpic.cn/private-image' };
const request = (content: string, quote = false) => qqRequest({
  kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'user', groupOpenid: 'group',
  messageId: 'message', timestamp: new Date(at).toISOString(), content,
  ...(quote ? { msgType: 103, msgElements: [{ msg_idx: 'quoted', attachments: [attachment] }] } : { attachments: [attachment] })
}, at)!;
const hit = (score: number, name: string) => ({ score, path_segments: [{ page_no: 3, source_url: 'https://private.invalid',
  metadata: { title: { primary: 'Romanized', japanese_or_alias: name }, creators: [{ name: '作者' }], tags: ['private'] } }] });
const payload = { results: [hit(25, '误报'), hit(66, '候选'), hit(87.123, '原题'), hit(82, '原题')] };

test.each([['这个出自什么漫画', true], ['这是什么漫画', false]] as const)('binds a sanitized preview for %s', async (text, quote) => {
  const original = await sharp({ create: { width: 1200, height: 600, channels: 3, background: 'white' } }).withMetadata().png().toBuffer();
  const load = jest.fn().mockResolvedValue([original]);
  const search = jest.fn().mockResolvedValue(payload);
  const question = { ...request(text, quote), mediaIntent: 'none' as const };
  const session = createQQImageTools(question, {
    enabled: true, model: 'gpt-image-2.5-sunburst', quality: 'high', dailyLimit: 30, userDailyLimit: 3, timeoutMs: 180000, characters: []
  }, load, jest.fn(), undefined, undefined, undefined, search);
  const tool = session.tools.find(t => t.name === 'search_manga_source')!;
  await tool.execute({ imageIndex: 2 });
  expect(load).not.toHaveBeenCalled();
  const answer = '匹配到《原题》第3页。';
  const model = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{
    finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'lookup', type: 'function',
      function: { name: tool.name, arguments: JSON.stringify({ imageIndex: 1 }) } }] }
  }] }) }).mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{
    finish_reason: 'stop', message: { content: JSON.stringify({ answer, basis: 'evidence', evidenceIds: ['manga-1-1'] }) }
  }] }) });
  const run = createQQAnswerer({ url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'private-test-key' },
    undefined, model, undefined, session);
  await expect(run(question, new AbortController().signal)).resolves.toBe(answer);
  expect(JSON.stringify(model.mock.calls[1])).toContain('manga-1-1');
  const result = await tool.execute({ imageIndex: 1 });
  await session.tools.find(t => t.name === 'read_image_sources')!.execute({});
  expect(load).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledWith(session.previews!()[0]);
  const metadata = await sharp(search.mock.calls[0][0]).metadata();
  expect(metadata.width).toBe(1024);
  expect(metadata.exif).toBeUndefined();
  expect(result).toMatchObject({ matches: [
    { title: '原题', authors: ['作者'], page: 3, score: 87.12 }, { title: '候选', score: 66 }
  ] });
  expect(JSON.stringify(result)).not.toContain('private');
  const citations = new Set<string>();
  collectQQCitations(boundedQQEvidence(result).data, citations);
  expect([...citations]).toEqual(['manga-1-1', 'manga-1-2']);
});

test('does not export history, videos, ordinary image questions, or opted-out images', () => {
  const input = request('求出处');
  for (const q of [request('看看这张图'), request('不要搜图，这是什么漫画'), { ...input, imageInput: undefined },
    { ...input, videoInput: { urls: ['video'] } }, { ...input, mediaIntent: 'image_edit' as const }]) {
    expect(qqMangaTool(q, jest.fn(), jest.fn())).toBeUndefined();
  }
});

test('weak results are not guesses and transport errors do not leak', async () => {
  expect(qqMangaMatches({ results: [hit(39, '误报'), hit(112, '无效'), null] }, 1).matches).toEqual([]);
  const tool = qqMangaTool(request('求出处'), async () => [Buffer.from('page')], async () => { throw new Error('private'); })!;
  expect(await tool.execute({ imageIndex: 1 })).toEqual({ message: expect.stringContaining('稍后') });
});

test('posts once and polls the same job, with a fixed-origin result lookup', async () => {
  const json = (data: unknown) => new Response(JSON.stringify(data));
  const transport = jest.fn().mockResolvedValueOnce(json({ state: 'uploading' }))
    .mockResolvedValueOnce(json({ state: 'completed', result_id: 'id-123' })).mockResolvedValueOnce(json(payload));
  const search = createQQMangaSearch(new AbortController().signal, transport);
  expect(await search(Buffer.from('page'))).toEqual(payload);
  const [[url, options], [poll], [result]] = transport.mock.calls;
  expect(url.startsWith('https://soutubot.moe/api/search/jobs/')).toBe(true);
  expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
  expect(options.body.getBuffer().toString()).toContain('filename="page.jpg"');
  expect(poll).toBe(url);
  expect(result).toBe('https://soutubot.moe/api/results/id-123');
});

test('aborting a pending job stops subsequent requests', async () => {
  const controller = new AbortController();
  const transport = jest.fn(async () => {
    controller.abort();
    return new Response(JSON.stringify({ state: 'queued' }));
  });
  await expect(createQQMangaSearch(controller.signal, transport)(Buffer.from('page'))).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(1);
});
