import { qqToolResponses } from './QQToolResponses';
import { officialBody } from './OpenAIFirst';

const url = 'https://api.openai.com/v1/chat/completions';
const definition = { name: 'read_recent', strict: true, parameters: { type: 'object' } };
const tools = [{ type: 'function', function: definition }];
const call = { type: 'function_call', call_id: 'call_1', name: 'read_recent', arguments: '{}' };
const args = (fields: object) => ({ body: officialBody(JSON.stringify({
  model: 'gpt-6.3-astra', max_tokens: 3072, messages: [{ role: 'user', content: 'test' }], ...fields
}), '/v1/chat/completions') });
const response = (output: unknown[]) => ({ ok: true, json: async () => ({
  status: 'completed', output, usage: { input_tokens: 120, output_tokens: 40 }
}) });

test('official QQ tool calls preserve schema, call ID, previews and measured usage through the final turn', async () => {
  const send = jest.fn().mockResolvedValueOnce(response([{ type: 'reasoning' }, call]))
    .mockResolvedValueOnce(response([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{}' }] }]));
  const post = qqToolResponses(send);
  const schema = { name: 'qq_answer', strict: true, schema: { type: 'object' } };
  const first = await post(url, args({ tools, parallel_tool_calls: false, tool_choice: 'auto',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'test' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA', detail: 'high' } }] }],
    response_format: { type: 'json_schema', json_schema: schema } }));
  expect(send.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses');
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({
    model: 'gpt-6.3-astra', store: false, max_output_tokens: 3072, parallel_tool_calls: false, tool_choice: 'auto',
    tools: [{ type: 'function', ...definition }], text: { format: { type: 'json_schema', ...schema } },
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'test' }, { type: 'input_image', detail: 'high' }] }]
  });
  const decoded = await first.json() as any;
  expect(decoded.usage).toEqual({ prompt_tokens: 120, completion_tokens: 40 });
  expect(decoded.choices[0].finish_reason).toBe('tool_calls');
  const second = await post(url, args({ tool_choice: 'none', messages: [
    { role: 'assistant', ...decoded.choices[0].message }, { role: 'tool', tool_call_id: 'call_1', content: 'ok' }
  ] }));
  const body = JSON.parse(send.mock.calls[1][1].body);
  expect(body.input).toEqual([call, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }]);
  expect(body).not.toHaveProperty('tool_choice');
  expect(await second.json()).toMatchObject({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] });
});

test('plain chat and fallback pass through untouched, multiple calls cannot execute', async () => {
  const send = jest.fn().mockResolvedValueOnce(response([call, call]));
  const post = qqToolResponses(send);
  expect(await (await post(url, args({ tools }))).json()).toMatchObject({ choices: [] });
  const plain = args({}), original = args({ tools });
  await post(url, plain);
  await post('http://localhost/v1/chat/completions', original, true);
  expect(send.mock.calls.slice(1)).toEqual([[url, plain], ['http://localhost/v1/chat/completions', original, true]]);
});
