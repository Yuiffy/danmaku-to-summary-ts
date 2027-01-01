import { officialBody, preferOpenAI } from './OpenAIFirst';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('QQ final answers omit tool controls only on official chat requests without tools', () => {
  const body = { model: 'gpt-6-luna', tool_choice: 'none', parallel_tool_calls: false };
  const chat = '/v1/chat/completions';
  expect(JSON.parse(officialBody(JSON.stringify(body), chat)!)).toEqual({ model: body.model });
  const withTools = { ...body, tools: [{ type: 'function', function: { name: 'read_context' } }] };
  expect(JSON.parse(officialBody(JSON.stringify(withTools), chat)!)).toEqual(withTools);
  expect(JSON.parse(officialBody(JSON.stringify(body), '/v1/responses')!)).toEqual(body);
});

test('only GPT uses official credentials and fallback preserves original request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gpt-test-'));
  const file = join(dir, 'keys.json');
  try {
    writeFileSync(file, JSON.stringify({ providers: { daiYu: { apiKey: 'legacy' },
      'yuiffy-openai-api-provider': { enabled: true, apiKey: 'primary' } } }));
    const send = jest.fn().mockResolvedValueOnce({ ok: false, status: 429 }).mockResolvedValue({ ok: true });
    const post = preferOpenAI(send as any, file);
    const url = 'http://localhost/v1/chat/completions';
    const args = { headers: { Authorization: 'Bearer legacy' }, body: JSON.stringify({ model: 'gpt-6-luna', max_tokens: 128 }) };
    await post(url, args);
    expect(send.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
    expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer primary');
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ model: 'gpt-6-luna', max_completion_tokens: 128 });
    expect(send.mock.calls[1]).toEqual([url, args]);
    await post(url, { ...args, body: JSON.stringify({ model: 'glm' }) });
    expect(send.mock.calls[2][0]).toBe(url);
    await post(url, args);
    expect(send).toHaveBeenCalledTimes(4);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
