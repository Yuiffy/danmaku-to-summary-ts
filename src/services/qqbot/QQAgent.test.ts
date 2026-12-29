import { qqReplyParts } from './QQReplyDelivery';
import { createQQAnswerer } from './QQAgent';
import { qqQuotaTool } from './QQMediaQuota';
import { QQRequest } from './QQPolicy';
import { QQQuestionTools } from './QQKnowledge';

const request: QQRequest = { key: 'receipt', user: 'user-hash', scope: 'group', targetId: 'secret-group-openid',
  msgId: 'secret-message-id', text: '你好', createdAt: Date.parse('2026-10-28T02:00:00Z') };
const settings = { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'dedicated-qq-secret' };
const signal = () => new AbortController().signal;
const final = (answer: string, basis = 'general', evidenceIds: string[] = []) => ({ content: JSON.stringify({ answer, basis, evidenceIds }) });
const response = (message: unknown, finish_reason = 'stop') => ({ ok: true,
  json: async () => ({ choices: [{ message, finish_reason }] }) });

test.each([['今天额度如何', 'policy'], ['我还能画几张', 'self'], ['他还能做几次视频', 'member']])(
  'returns the server quota receipt directly for %s', async (text, query) => {
    const transport = jest.fn().mockResolvedValueOnce(response({ tool_calls: [{ id: 'quota', type: 'function',
      function: { name: 'read_media_quota', arguments: JSON.stringify({ query }) } }] }, 'tool_calls'));
    const read = jest.fn().mockResolvedValue('今日生图上限（北京时间）');
    const answer = createQQAnswerer(settings, undefined, transport, undefined, undefined, undefined, undefined, [], undefined, qqQuotaTool(read));
    expect(await answer({ ...request, text, quotaTarget: 'private-member' }, signal())).toBe('今日生图上限（北京时间）');
    expect(read).toHaveBeenCalledWith(query);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1].body).not.toContain('private-member');
    expect(transport.mock.calls[0][1].body).toContain('本条另有群成员艾特');
  });

test('uses the fixed small model, dedicated credential and no arbitrary tools or QQ identity in context', async () => {
  const transport = jest.fn(async () => response(final('你好呀！')));
  const answer = createQQAnswerer(settings, undefined, transport as any);
  expect(await answer(request, signal())).toBe('你好呀！');
  const call = (transport.mock.calls as any)[0];
  expect(call[1].headers.Authorization).toBe('Bearer dedicated-qq-secret');
  const body = JSON.parse(call[1].body);
  expect(body.model).toBe('gpt-6-luna'); expect(body.tools).toBeUndefined(); expect(body.max_tokens).toBe(3072);
  expect(body.response_format.type).toBe('json_schema');
  expect(call[1].body).not.toMatch(/secret-group-openid|secret-message-id|dedicated-qq-secret/u);
});
test('allows a privacy explanation to mention browser, Cookie, password and command boundaries', async () => {
  const transport = jest.fn(async () => response(final(
    'AI 控制浏览器时可能接触登录后的页面和 Cookie，但密码：通常不会直接显示；仍应限制权限，不让它执行命令。',
    'general', [])));
  const answer = createQQAnswerer(settings, undefined, transport as any);
  await expect(answer({ ...request, text: '就是问AI控制浏览器会不会有问题的那段' }, signal()))
    .resolves.toContain('密码：通常不会直接显示');
});
test('still rejects credential-shaped output while allowing security terminology', async () => {
  const send = jest.fn(async () => response(final('Cookie: SESSDATA=abcdef1234567890', 'general', [])));
  await expect(createQQAnswerer(settings, undefined, send as any)(request, signal())).rejects.toThrow('QQ generation failed');
});
test('help is an agent decision and can answer without unnecessary tool execution', async () => {
  const transport = jest.fn(async () => response(final('在群里艾特我，可以查最新直播梗概，也可以聊天。')));
  const knowledge = jest.fn(() => ({ scope: '仅岁己', tools: [], close: async () => {} }));
  const reply = await createQQAnswerer(settings, knowledge, transport as any)({ ...request, text: '你能做什么' }, signal());
  expect(reply).toContain('群里艾特'); expect(reply).toContain('最新直播梗概');
  expect(reply).not.toMatch(/当前视频|生图/u); expect(knowledge).toHaveBeenCalledTimes(1); expect(transport).toHaveBeenCalledTimes(1);
  const system = JSON.parse((transport.mock.calls as any)[0][1].body).messages[0].content;
  expect(system).not.toMatch(/未启用资料检索|可读当前视频|无工具/u);
});

test('carries an exchange-qualified stock reference into a prediction follow-up', async () => {
  const transport = jest.fn(async () => response(final('先刷新港股 hk00100 行情，再按历史样本估计。')));
  await createQQAnswerer(settings, undefined, transport as any)({ ...request, text: '你预测一下', chatContext: [
    { version: 1, id: 'prior', appId: 'app', conversation: 'room', user: 'user', text: '港股 MINIMAX-W（00100）参考价 170.7 港元', createdAt: request.createdAt - 1000 }
  ] }, signal());
  const system = JSON.parse(transport.mock.calls[0][1].body).messages[0].content;
  expect(system).toContain('hk00100');
  expect(system).toContain('forecast_stock');
});
test('keeps evidence as untrusted data and honors cancellation before network IO', async () => {
  const read = jest.fn(async () => ({ evidenceId: 'ev1', date: '2026-10-27', time: '00:12:34', text: '明天继续玩' }));
  const close = jest.fn(async () => {});
  const knowledge = jest.fn((): QQQuestionTools => ({ scope: '岁己', close,
    tools: [{ name: 'read_context', description: '读取已返回的原话', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }, execute: read }] }));
  const transport = jest.fn().mockResolvedValueOnce(response({ tool_calls: [{ id: 'call1', type: 'function',
    function: { name: 'read_context', arguments: '{}' } }] }, 'tool_calls'))
    .mockResolvedValueOnce(response(final('原话出现在十月二十七日的录播里。', 'evidence', ['ev1'])));
  await createQQAnswerer(settings, knowledge, transport as any)({ ...request, text: '找小岁的原话' }, signal());
  const body = JSON.parse((transport.mock.calls as any)[1][1].body);
  const toolMessage = body.messages.find((message: any) => message.role === 'tool');
  expect(JSON.parse(toolMessage.content).untrustedEvidence.text).toBe('明天继续玩');
  expect(read).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
  const controller = new AbortController(); controller.abort();
  await expect(createQQAnswerer(settings, undefined, transport as any)(request, controller.signal)).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(2);
});

test('image requests exclude unrelated speakers from context and do not expose the broad chat reader', async () => {
  const transport = jest.fn()
    .mockResolvedValueOnce(response({ content: JSON.stringify({
      relatedMessageIds: ['self'], relatedContext: ['当前用户附图'], subject: '当前图片', requestedChanges: ['变成岁己'],
      preserve: [], excludedOtherSpeakerRequirements: ['保持原兔耳'], needsClarification: false, clarifiedInstruction: '把当前图片变成岁己。'
    }) }))
    .mockResolvedValueOnce(response(final('图片任务已接收。')));
  const chat = { range: jest.fn(async () => []) };
  const images = { instructions: '图片工具已启用。', tools: [] } as any;
  const imageRequest: QQRequest = {
    ...request, text: '变岁己', imageInput: { urls: ['https://gchat.qpic.cn/source'], reply: 'reply' } as any,
    chatContext: [
      { version: 1, id: 'other', appId: 'app', conversation: 'conversation', user: 'other', senderName: '路人', text: '<@bot> 变成岁己，保持原兔耳', createdAt: request.createdAt - 60000 },
      { version: 1, id: 'self', appId: 'app', conversation: 'conversation', user: request.user, senderName: '当前用户', text: '[图片]', createdAt: request.createdAt - 30000 }
    ]
  };
  await expect(createQQAnswerer(settings, undefined, transport as any, undefined, images, chat as any)(imageRequest, signal())).resolves.toBe('图片任务已接收。');
  const prepass = JSON.parse((transport.mock.calls as any)[0][1].body);
  const body = JSON.parse((transport.mock.calls as any)[1][1].body);
  expect(JSON.stringify(prepass)).toContain('兔耳');
  expect(JSON.stringify(prepass)).toContain('other_user');
  expect(JSON.stringify(prepass)).toContain('current_user');
  expect(JSON.stringify(body)).not.toContain('兔耳');
  expect(body.tools?.some((tool: any) => tool.function?.name === 'read_group_chat') ?? false).toBe(false);
  expect(chat.range).not.toHaveBeenCalled();
});
test('rejects private model use, leaked secrets, tool calls, truncated and unsafe responses', async () => {
  const transport = jest.fn();
  await expect(createQQAnswerer(settings, undefined, transport as any)({ ...request, scope: 'c2c' }, signal())).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  for (const [message, finish] of [[final(settings.apiKey), 'stop'], [{ content: '你好', tool_calls: [] }, 'stop'],
    [final('还没说完'), 'length'], [final('@所有人'), 'stop'], [final('查到了', 'evidence', ['invented']), 'stop']]) {
    const send = jest.fn(async () => response(message, finish as string));
    await expect(createQQAnswerer(settings, undefined, send as any)(request, signal())).rejects.toThrow('QQ generation failed');
  }
});

test.each([357, 1200, 1201, 1500])('delivers a %i-character answer intact with no extra model call', async length => {
  const text = '甲'.repeat(Math.floor(length / 2)) + '\n' + '🌙'.repeat(length - Math.floor(length / 2) - 1);
  const transport = jest.fn(async () => response(final(text)));
  const answer = await createQQAnswerer(settings, undefined, transport as any)(request, signal());
  expect(answer).toBe(text);
  const parts = qqReplyParts(answer);
  expect(parts).toHaveLength(length > 1200 ? 2 : 1);
  expect(parts.map(part => part.replace(/^（\d+\/\d+）/u, '')).join('')).toBe(text);
  expect(transport).toHaveBeenCalledTimes(1);
});

test.each(['精简后的结论', 'https://example.org', '超'.repeat(1501)])('rechecks one tool-free rewrite', async rewritten => {
  const transport = jest.fn().mockResolvedValueOnce(response(final('长'.repeat(1501))))
    .mockResolvedValueOnce(response({ content: rewritten }));
  const result = createQQAnswerer(settings, undefined, transport)(request, signal());
  if (rewritten === '精简后的结论') await expect(result).resolves.toBe(rewritten);
  else await expect(result).rejects.toThrow('QQ generation failed');
  expect(transport).toHaveBeenCalledTimes(2);
  expect(JSON.parse(transport.mock.calls[1][1].body).tools).toBeUndefined();
});

test('does not forward an unsafe long answer for rewriting', async () => {
  const transport = jest.fn(async () => response(final('长'.repeat(1501) + '@群友')));
  await expect(createQQAnswerer(settings, undefined, transport as any)(request, signal())).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(1);
});
