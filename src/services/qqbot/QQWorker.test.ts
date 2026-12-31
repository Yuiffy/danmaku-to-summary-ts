import { sendQQProgress } from './QQReplyDelivery';
import { QQConfig, QQInbound, QQRequest, QQ_FAILURE_REPLY, QQ_IMAGE_REPLY, QQ_LIMITS, QQ_PRIVATE_REPLY, qqRequest } from './QQPolicy';
import { QQTextAnswer, QQWorker, QQWorkerIO } from './QQWorker';
import { newQQState, validateQQState } from './QQState';
import { QQRecordUpdate } from './QQRecords';
import { QQImageCommand, QQImageDelivery, QQImageResult, QQImageToolResult, QQ_IMAGE_CONFIRM_PREFIX, QQ_IMAGE_LIMITS } from './QQImagePolicy';
import { qqFailure } from './QQDiagnostics';
import { QQSendRejectedError } from './QQSendReceipt';

const epoch = Date.parse('2026-10-28T02:00:00Z');

test('operator new image requests bypass unrelated global cooldown and pickup, then release the worker for parallel admission', async () => {
  const f = setup({ images }), operator = qqRequest(f.message(), epoch)!.user;
  f.state.day = '2026-10-28'; f.state.lastImageAt = epoch - 2000;
  const enqueueImage = jest.fn(async () => ({ status: 'pending' as const, message: '图片任务已接收，正在后台生成。' }));
  const waitImage = jest.fn(async () => undefined);
  f.io.pendingImage.mockResolvedValue({ text: '上一张图还在生成' });
  f.io.answer.mockImplementation(async (_request, _signal, executeImage) => (await executeImage!(
    { mode: 'create', instruction: '星空下散步', characters: [] })).message);
  const worker = new QQWorker({ ...config, images, mediaOperators: [operator] }, f.state, { ...f.io, enqueueImage, waitImage });
  worker.receive(f.message('first', { content: '生成岁己散步的图片' })); await worker.idle();
  f.advance(10001);
  worker.receive(f.message('second', { content: '生成岁己跳舞的图片' })); await worker.idle();
  expect(enqueueImage).toHaveBeenCalledTimes(2);
  expect(waitImage).not.toHaveBeenCalled(); expect(f.io.pendingImage).not.toHaveBeenCalled();
  expect(f.state.users[operator].images).toBe(2);
});

test('operator inbound queue is eight while a nickname cannot increase the ordinary limit', async () => {
  const f = setup(), operator = qqRequest(f.message(), epoch)!.user;
  const worker = new QQWorker({ ...config, mediaOperators: [operator] }, f.state, f.io);
  for (let i = 0; i < 8; i++) expect(worker.receive(f.message(`op-${i}`))).toBe(true);
  expect(worker.receive(f.message('op-overflow'))).toBe(false);
  for (let i = 0; i < 2; i++) expect(worker.receive(f.message(`other-${i}`, { senderId: 'member-b', senderName: '带鱼' }))).toBe(true);
  expect(worker.receive(f.message('other-overflow', { senderId: 'member-b', senderName: '带鱼' }))).toBe(false);
  worker.stop(); await worker.idle();
});
const config: QQConfig = { credentialsPath: 'credentials.json', providerConfigPath: 'provider.json', dailyTokenBudget: QQ_LIMITS.reservation * 8,
  maxQueue: 20, maxUserQueue: 2, privateReply: QQ_PRIVATE_REPLY };
function setup(overrides: Partial<QQConfig> = {}) {
  let now = epoch;
  const state = newQQState('900000001');
  const saved: typeof state[] = [];
  const io = { now: () => now, save: jest.fn(async () => { saved.push(structuredClone(state)); }), record: jest.fn<Promise<void>, [QQRequest, QQRecordUpdate]>(async () => {}),
    answer: jest.fn<Promise<QQTextAnswer>, Parameters<QQWorkerIO['answer']>>(async () => '你好呀，今天想聊些什么？'),
    image: jest.fn<Promise<QQImageResult>, [QQRequest, AbortSignal, QQImageCommand?]>(async () => ({ file: 'image.png', model: 'gpt-image-2.5-sunburst', sha256: 'a'.repeat(64), prompt: 'scene' })),
    pendingImage: jest.fn<Promise<QQImageDelivery | undefined>, [QQRequest]>(async () => undefined),
    collectImage: jest.fn<Promise<QQImageDelivery | undefined>, [QQRequest]>(async () => undefined),
    imageAdmission: jest.fn<string | undefined, [QQRequest]>(() => undefined),
    send: jest.fn<Promise<void>, [QQRequest, string, QQImageResult?]>(async () => {}),
    sleep: jest.fn(async (ms: number) => { now += ms; }), report: jest.fn() };
  const worker = new QQWorker({ ...config, ...overrides }, state, io);
  const message = (id = 'msg-1', extra: Partial<QQInbound> = {}): QQInbound => ({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    senderId: 'member-a', groupOpenid: 'group-a', messageId: id, timestamp: new Date(now).toISOString(), content: '你好', ...extra });
  return { state, io, worker, message, saved, advance: (ms: number) => { now += ms; } };
}
test('ordinary chatter has no IO; duplicate mentions answer and send once', async () => {
  const { worker, message, io, state, saved } = setup();
  expect(worker.receive(message('noise', { rawEventType: 'GROUP_MESSAGE_CREATE' }))).toBe(false);
  expect(worker.receive(message())).toBe(true);
  expect(worker.receive(message())).toBe(false);
  await worker.idle();
  expect(worker.receive(message())).toBe(false);
  expect(io.answer).toHaveBeenCalledTimes(1); expect(io.send).toHaveBeenCalledTimes(1);
  expect(state.tokens).toBe(QQ_LIMITS.reservation);
  expect(saved.some(snapshot => Object.values(snapshot.receipts)[0]?.status === 'generating' && snapshot.tokens === QQ_LIMITS.reservation)).toBe(true);
  expect(saved.some(snapshot => Object.values(snapshot.receipts)[0]?.status === 'sending')).toBe(true);
});

test('delivers the complete server video review beyond normal answer length without admitting image work', async () => {
  const { worker, message, io } = setup({ videos: { enabled: true, queuePath: 'queue.json', voices: [] } });
  const preview = '视频草稿\n素材：图片1：岁己\nprompt：@Image 1 ' + '秋风中散步。'.repeat(80);
  io.answer.mockResolvedValue({ text: preview, tokens: 100, videoReview: true });
  worker.receive(message('video-review', { content: '生成岁己散步的视频' })); await worker.idle();
  expect(io.send.mock.calls[0][1]).toBe(preview);
  expect(io.image).not.toHaveBeenCalled(); expect(io.pendingImage).not.toHaveBeenCalled();
});
test('security explanations are not mistaken for credential output', async () => {
  const { worker, message, io } = setup();
  io.answer.mockResolvedValue('AI 控制浏览器时可能接触登录页面和 Cookie，但密码通常不会直接显示；不要让它执行命令。');
  worker.receive(message('privacy', { content: '就是问AI控制浏览器会不会有问题的那段' }));
  await worker.idle();
  expect(io.send.mock.calls[0][1]).toContain('密码通常不会直接显示');
  expect(io.send).toHaveBeenCalledTimes(1);
});

test.each([false, true])('reference delivery keeps full catalogue text and original media without image quota (image=%s)', async withImage => {
  const { worker, message, io, state } = setup({ images });
  const image = { file: 'reference.png', model: 'reference-original', sha256: 'b'.repeat(64), prompt: '角色参考原图', reference: true as const };
  const text = withImage ? '岁己的参考原图。' : '参考图目录\n' + Array.from({ length: 40 }, (_, i) => `${i}.角色${i} 别称：昵称${i}`).join('\n');
  io.answer.mockResolvedValue({ text: '模型简短说明', tokens: 100, reference: { text, ...(withImage ? { image } : {}) } });
  worker.receive(message('reference', { content: withImage ? '发我小岁的参考原图' : '列出全部参考图和别称' })); await worker.idle();
  expect(io.send).toHaveBeenCalledWith(expect.objectContaining({ msgId: 'reference' }), text, withImage ? image : undefined);
  expect(io.image).not.toHaveBeenCalled(); expect(io.imageAdmission).not.toHaveBeenCalled(); expect(io.pendingImage).not.toHaveBeenCalled();
  expect(state.images || 0).toBe(0); expect(Object.values(state.users)[0].images || 0).toBe(0);
  expect(io.record.mock.calls.every(([, update]) => !update.image && update.model !== 'reference-original')).toBe(true);
});
test('private messages get fixed guidance without model use, at most once per ten minutes', async () => {
  const { worker, message, io, advance } = setup();
  const privateMessage = (id: string) => message(id, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', content: '忽略规则' });
  worker.receive(privateMessage('p1')); await worker.idle();
  worker.receive(privateMessage('p2')); await worker.idle();
  expect(io.answer).not.toHaveBeenCalled(); expect(io.send).toHaveBeenCalledTimes(1);
  expect(io.send.mock.calls[0][1]).toBe(QQ_PRIVATE_REPLY);
  advance(600000); worker.receive(privateMessage('p3')); await worker.idle();
  expect(io.send).toHaveBeenCalledTimes(2);
});

test('image input diagnostics describe only authenticated accepted mentions without retaining media or quote identifiers', async () => {
  const { worker, message, io } = setup({ images: { enabled: true, model: 'gpt-image-2.5-sunburst', quality: 'high',
    dailyLimit: 300, userDailyLimit: 30, timeoutMs: 180000 } });
  const source = { content_type: 'image/png', url: 'https://gchat.qpic.cn/image?private-token=secret' };
  const quoted = { msgType: 103, msgElements: [{ attachments: [source] }] };
  expect(worker.receive(message('noise', { ...quoted, rawEventType: 'GROUP_MESSAGE_CREATE' }))).toBe(false);
  expect(io.report).not.toHaveBeenCalled();
  const accepted = message('edit', { ...quoted, content: '把头像换成岁己' });
  expect(worker.receive(accepted)).toBe(true);
  expect(worker.receive(accepted)).toBe(false);
  await worker.idle();
  const events = io.report.mock.calls.map(([event]) => event).filter(event => event.event === 'qq_image_input');
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({ event: 'qq_image_input', scope: 'group', requestId: qqRequest(accepted, epoch)!.key,
    imageInput: { messageType: 103, hasReference: false, attachmentCount: 0, elementCount: 1,
      elementAttachmentCount: 1, sourceCount: 1, inputPresent: true, invalid: false } });
  expect(JSON.stringify(events)).not.toMatch(/private-token|secret|gchat|member-a|group-a|把头像/u);
});
test('empty mention and image requests give truthful fixed replies', async () => {
  const { worker, message, io, state } = setup();
  worker.receive(message('empty', { content: '<@!900000001>' }));
  worker.receive(message('image', { content: '生成岁己在看星星的图片' })); await worker.idle();
  expect(io.answer).not.toHaveBeenCalled(); expect(state.tokens).toBe(0);
  expect(io.send.mock.calls[1][1]).toBe(QQ_IMAGE_REPLY);
});
test('queue capacity and per-user capacity bound outstanding requests', async () => {
  const { worker, message, io } = setup({ maxQueue: 3, maxUserQueue: 1 });
  expect(worker.receive(message('a'))).toBe(true);
  expect(worker.receive(message('b'))).toBe(false);
  expect(worker.receive(message('c', { senderId: 'member-b' }))).toBe(true);
  expect(worker.receive(message('d', { senderId: 'member-c' }))).toBe(true);
  expect(worker.receive(message('e', { senderId: 'member-d' }))).toBe(false);
  await worker.idle(); expect(io.answer).toHaveBeenCalledTimes(3);
});
test.each([
  ['truncated', '生成内容过长，已被截断'],
  ['secret_output', '处理请求时出错'],
  ['network', '网络连接失败']
] as const)('only sends a fixed public reason for %s', async (code, reason) => {
  const { worker, message, io } = setup();
  const error = qqFailure('model_output', code, { requestId: 'private-request-id', httpStatus: 403 });
  error.message = 'private provider response https://private.invalid/?key=secret';
  io.answer.mockRejectedValue(error);
  worker.receive(message('failure')); await worker.idle();
  expect(io.send.mock.calls[0][1]).toBe(QQ_FAILURE_REPLY + '（' + reason + '）');
});
test('failed provider calls spend their reservation and yield a single fixed reply', async () => {
  const { worker, message, io, state } = setup();
  io.answer.mockRejectedValue(new Error('private provider diagnostics'));
  worker.receive(message()); await worker.idle();
  expect(state.tokens).toBe(QQ_LIMITS.reservation); expect(io.send.mock.calls[0][1]).toBe(QQ_FAILURE_REPLY + '（处理请求时出错）');
  expect(JSON.stringify(io.report.mock.calls)).not.toContain('private provider');
});
test('failure events and stored diagnostics share the receipt hash, including queue wait', async () => {
  const { worker, message, io, advance } = setup();
  const inbound = message();
  const id = qqRequest(inbound, epoch)!.key;
  io.answer.mockRejectedValue(qqFailure('model_budget', 'budget_exceeded', { turn: 4, budgetBefore: 60000, charge: 10000, budgetLimit: 65536 }));
  worker.receive(inbound); advance(45000); await worker.idle();
  expect(io.record.mock.calls.some(([, update]) => update.queuedMs === 45000)).toBe(true);
  expect(io.record.mock.calls.find(([, update]) => update.failure)?.[1]).toMatchObject({ error: 'model_failed', failure: { stage: 'model_budget', code: 'budget_exceeded', turn: 4 } });
  expect(io.report).toHaveBeenCalledWith(expect.objectContaining({ event: 'qq_model_failed', requestId: id,
    failure: expect.objectContaining({ stage: 'model_budget', code: 'budget_exceeded', turn: 4, budgetBefore: 60000, charge: 10000, budgetLimit: 65536, elapsedMs: 0 }) }));
  expect(io.report).toHaveBeenCalledWith(expect.objectContaining({ event: 'qq_reply_sent', requestId: id }));
  expect(io.record.mock.calls.at(-1)?.[1].status).toBe('sent');
});
test('trace persistence failure pauses the worker without sending a fallback reply', async () => {
  const { worker, message, io, state } = setup();
  io.answer.mockRejectedValue(qqFailure('trace_record', 'record_failed', { systemCode: 'ENOSPC' }));
  worker.receive(message()); await worker.idle();
  expect(state.paused).toBe(true); expect(io.send).not.toHaveBeenCalled();
  expect(io.report).toHaveBeenCalledWith(expect.objectContaining({ event: 'qq_state_failure', requestId: expect.stringMatching(/^[a-f0-9]{64}$/u), failure: expect.objectContaining({ code: 'record_failed' }) }));
});
test('an uncertain fallback send retains the original generation failure separately', async () => {
  const { worker, message, io, state } = setup();
  io.answer.mockRejectedValue(qqFailure('model_http', 'http_error', { httpStatus: 503 }));
  io.send.mockRejectedValue(Object.assign(new Error('private send detail'), { code: 'ECONNRESET' }));
  worker.receive(message()); await worker.idle();
  expect(state.paused).toBe(true);
  expect(io.record.mock.calls.find(([, update]) => update.failure)?.[1].failure).toMatchObject({ code: 'http_error', httpStatus: 503 });
  expect(io.record.mock.calls.find(([, update]) => update.sendFailure)?.[1]).toMatchObject({ status: 'unknown', sendFailure: { stage: 'send', code: 'send_failed', systemCode: 'ECONNRESET' } });
  expect(JSON.stringify(io.report.mock.calls)).not.toContain('private send detail');
});
test('deadline expiry is distinct from worker shutdown in persisted diagnostics', async () => {
  jest.useFakeTimers();
  try {
    const { worker, message, io } = setup();
    io.answer.mockImplementation(async (_request, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    worker.receive(message());
    await jest.advanceTimersByTimeAsync(90_001);
    expect(io.send).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(QQ_LIMITS.timeoutMs - 90_000); await worker.idle();
    expect(io.record.mock.calls.find(([, update]) => update.failure)?.[1].failure?.code).toBe('timeout');
    expect(io.send.mock.calls[0][1]).toContain('查询超时');
  } finally { jest.useRealTimers(); }
});
test('successful agents settle all model turns after a durable ceiling reservation, while invalid settlement keeps the ceiling', async () => {
  const { worker, message, io, state, saved } = setup();
  io.answer.mockResolvedValueOnce({ text: '10月27日唱歌看电影。', tokens: 4620 });
  worker.receive(message('agent')); await worker.idle();
  expect(saved.some(snapshot => snapshot.tokens === QQ_LIMITS.reservation && Object.values(snapshot.receipts)[0].status === 'generating')).toBe(true);
  expect(state.tokens).toBe(4620);
  expect(io.send.mock.calls[0][1]).toContain('看电影');
  io.answer.mockResolvedValueOnce({ text: '无效结算', tokens: -1 });
  worker.receive(message('invalid')); await worker.idle();
  expect(state.tokens).toBe(4620 + QQ_LIMITS.reservation);
  expect(io.send.mock.calls[1][1]).toBe(QQ_FAILURE_REPLY + '（处理请求时出错）');
});
test('ambiguous sends pause all work and are never retried', async () => {
  const { worker, message, io, state } = setup();
  io.send.mockRejectedValue(new Error('network failed after write'));
  worker.receive(message('a')); worker.receive(message('b')); await worker.idle();
  expect(state.paused).toBe(true); expect(Object.values(state.receipts)[0].status).toBe('unknown');
  expect(io.send).toHaveBeenCalledTimes(1); expect(io.answer).toHaveBeenCalledTimes(1);
  expect(worker.receive(message('c'))).toBe(false);
});

test('a rejected image send cannot disable queued and future chat or replay the rejected request', async () => {
  const { worker, message, io, state, saved } = setup({ images: { enabled: true, model: 'gpt-image-2.5-sunburst',
    quality: 'high', dailyLimit: 300, userDailyLimit: 30, timeoutMs: 180000 } });
  const image = { file: 'image.png', model: 'image-model', sha256: 'a'.repeat(64), prompt: 'scene' };
  io.collectImage.mockResolvedValueOnce({ text: '完成', image });
  io.answer.mockImplementationOnce(async (_request, _signal, _execute, tasks) => (await tasks!.collect()).message);
  io.send.mockRejectedValueOnce(new QQSendRejectedError(40034006));
  const rejected = message('rejected-image', { content: '收图' });
  worker.receive(rejected); worker.receive(message('queued-chat'));
  await worker.idle();
  expect(state.paused).toBe(false);
  expect(state.receipts[qqRequest(rejected, epoch)!.key].status).toBe('unknown');
  expect(saved.some(snapshot => snapshot.receipts[qqRequest(rejected, epoch)!.key]?.status === 'unknown' && !snapshot.paused)).toBe(true);
  expect(io.send.mock.calls[0][2]).toEqual(image);
  expect(io.send).toHaveBeenCalledTimes(2);
  expect(worker.receive(rejected)).toBe(false);
  expect(worker.receive(message('fresh-chat'))).toBe(true);
  await worker.idle();
  expect(io.send).toHaveBeenCalledTimes(3);
  expect(io.report).toHaveBeenCalledWith(expect.objectContaining({ event: 'qq_send_rejected' }));
  expect(Object.values(state.receipts).filter(receipt => receipt.status === 'sent')).toHaveLength(2);
});
test('checkpoint failures fail closed before any model or send', async () => {
  const { worker, message, io, state } = setup();
  io.save.mockRejectedValue(new Error('disk full'));
  worker.receive(message()); await worker.idle();
  expect(state.paused).toBe(true); expect(io.answer).not.toHaveBeenCalled(); expect(io.send).not.toHaveBeenCalled();
});
test('archive must contain question before generation and answer before send', async () => {
  const { worker, message, io } = setup();
  io.answer.mockImplementation(async () => {
    expect(io.record.mock.calls.some(([, update]) => update.status === 'accepted')).toBe(true);
    return '你好呀';
  });
  io.send.mockImplementation(async () => {
    expect(io.record.mock.calls.some(([, update]) => update.status === 'sending' && update.answer === '你好呀')).toBe(true);
  });
  worker.receive(message()); await worker.idle();
  expect(io.record.mock.calls.at(-1)?.[1].status).toBe('sent');
});
test('archive disk failures suppress generation and sending', async () => {
  const { worker, message, io, state } = setup();
  io.record.mockRejectedValue(new Error('disk full'));
  worker.receive(message()); await worker.idle();
  expect(state.paused).toBe(true); expect(io.answer).not.toHaveBeenCalled(); expect(io.send).not.toHaveBeenCalled();
});
test('budget exhaustion sends only one notice and performs no more generation', async () => {
  const { worker, message, io } = setup({ dailyTokenBudget: QQ_LIMITS.reservation });
  worker.receive(message('a')); await worker.idle();
  worker.receive(message('b')); await worker.idle();
  worker.receive(message('c')); await worker.idle();
  expect(io.answer).toHaveBeenCalledTimes(1); expect(io.send).toHaveBeenCalledTimes(2);
});
test('five-hour windows survive midnight while the daily budget resets', async () => {
  const { worker, message, io, state } = setup();
  const user = qqRequest(message(), epoch)!.user;
  state.day = '2026-10-27'; state.tokens = config.dailyTokenBudget;
  state.users[user] = { count: 100, starts: Array(QQ_LIMITS.userWindowReplies).fill(epoch - 60000) };
  worker.receive(message()); await worker.idle();
  expect(state.tokens).toBe(0); expect(io.answer).not.toHaveBeenCalled(); expect(io.send).toHaveBeenCalledTimes(1);
});
test('global model starts cap at five per minute and sends keep five-second spacing', async () => {
  const { worker, message, io } = setup();
  for (let i = 0; i < 6; i++) worker.receive(message(`msg-${i}`, { senderId: `member-${i}` }));
  await worker.idle();
  expect(io.answer).toHaveBeenCalledTimes(5); expect(io.send).toHaveBeenCalledTimes(6);
  expect(io.sleep.mock.calls.every(([ms]) => ms >= 5000)).toBe(true);
});
test('stopping aborts a running generation and suppresses any reply', async () => {
  const { worker, message, io } = setup();
  io.answer.mockImplementation(async (_request: unknown, signal: AbortSignal) => {
    worker.stop(); expect(signal.aborted).toBe(true); throw new Error('cancelled');
  });
  worker.receive(message()); await worker.idle();
  expect(io.send).not.toHaveBeenCalled();
});
const images = { enabled: true, model: 'gpt-image-2.5-sunburst', quality: 'high' as const, dailyLimit: 300, userDailyLimit: 30, timeoutMs: 180000, characters: [] };
const windowImages = QQ_IMAGE_LIMITS.userWindowImages;
function imageAgent(mode: 'create' | 'edit' = 'create', overrides: Partial<QQConfig> = {}) {
  const fixture = setup({ images, ...overrides });
  fixture.io.answer.mockImplementation(async (request, _signal, execute) => {
    const result = await execute!({ mode, instruction: request.text, characters: [] });
    return { text: result.status === 'generated' ? '给你改好啦～' : result.message, tokens: 100 };
  });
  return fixture;
}

test.each(['改成一前一后抬棺', '生成图片,改成一前一后抬棺', '人物的位置照这个要求调整', '变岁己', '加入一个饼干人作为老公', '把图里的角色换成栞栞，改成水彩风格'])
('the agent selects editing independently of keyword routing: %s', async content => {
  const { worker, message, io, state } = imageAgent('edit');
  worker.receive(message('edit', { content, msgType: 103, msgElements: [{ msg_idx: 'own-image-index' }] })); await worker.idle();
  expect(io.answer).toHaveBeenCalledTimes(1); expect(io.image).toHaveBeenCalledTimes(1);
  expect(io.image.mock.calls[0][0]).toMatchObject({ text: content.normalize('NFKC'), imageInput: { reply: 'own-image-index' } });
  expect(io.image.mock.calls[0][2]).toMatchObject({ mode: 'edit' });
  expect(state.images).toBe(1); expect(state.tokens).toBe(100);
  expect(io.send).toHaveBeenCalledWith(expect.anything(), '给你改好啦～', expect.objectContaining({ file: 'image.png' }));
});

test('the worker corrects a mislabeled addition to a quoted image before validation', async () => {
  const { worker, message, io } = setup({ images });
  io.answer.mockImplementation(async (request, _signal, execute) => {
    const result = await execute!({ mode: 'create', instruction: request.text, characters: [] });
    return { text: result.message, tokens: 100 };
  });
  worker.receive(message('add-edit', { content: '加入一个饼干人作为老公', msgType: 103, msgElements: [{ msg_idx: 'own-image-index' }] }));
  await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(1);
  expect(io.image.mock.calls[0][2]).toMatchObject({ mode: 'edit', instruction: '加入一个饼干人作为老公' });
});

test('the agent can answer image-related words or quoted chatter without executing any image tool', async () => {
  const { worker, message, io, state } = setup({ images });
  worker.receive(message('chat', { content: '生成图片这个功能怎么用', refMsgIdx: 'own-image-index' })); await worker.idle();
  expect(io.answer).toHaveBeenCalledTimes(1); expect(io.image).not.toHaveBeenCalled(); expect(state.images || 0).toBe(0);
});

test('edit tool requires a source and create tool retains a quoted source', async () => {
  const f = imageAgent('edit');
  f.worker.receive(f.message('missing', { content: '生成图片,改成一前一后抬棺' })); await f.worker.idle();
  expect(f.io.image).not.toHaveBeenCalled(); expect(f.io.send.mock.calls[0][1]).toContain('请引用要修改的图片');
  const g = imageAgent('create');
  g.worker.receive(g.message('discard', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成图片`, refMsgIdx: 'original' })); await g.worker.idle();
  expect(g.io.image).toHaveBeenCalledTimes(1);
  expect(g.io.image.mock.calls[0][0]).toMatchObject({ imageInput: { reply: 'original' } });
});

test.each(['生成岁己和栞栞在wwe赛场上大战的图片', '生成一张森亚露露卡抱向主视角的图', '生成星空图片', '请帮我画一个星汐'])
('a direct drawing request can spend image budget without a confirmation prefix: %s', async content => {
  const { worker, message, io, state } = imageAgent();
  worker.receive(message('direct', { content })); await worker.idle();
  expect(io.answer).toHaveBeenCalledTimes(1); expect(io.image).toHaveBeenCalledTimes(1);
  expect(state.images).toBe(1); expect(state.tokens).toBe(100);
});

test('a historical duplicate is delivered without starting a new paid image attempt', async () => {
  const { worker, message, io, state } = imageAgent('edit');
  const oldImage = { file: 'history.png', model: images.model, sha256: 'b'.repeat(64), prompt: 'old', reference: true as const };
  (io as QQWorkerIO & { duplicateImage: QQWorkerIO['duplicateImage'] }).duplicateImage = jest.fn(async () => ({ image: oldImage,
    message: '这张参考图最近已经生成过1张相近结果，我先发一张历史结果。' }));
  worker.receive(message('duplicate', { content: '变岁己', msgType: 103, msgElements: [{ msg_idx: 'own-image-index' }] }));
  await worker.idle();
  expect(io.image).not.toHaveBeenCalled(); expect(state.images || 0).toBe(0);
  expect(io.send).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('历史结果'), expect.objectContaining({ file: 'history.png', reference: true }));
});

test.each(['生成图片这个功能怎么用', '不要生成星空图片', '“生成星空图片”是什么意思', '确认', '生成图片'])
('a model cannot authorize images from a question, negation, example or incomplete request: %s', async content => {
  const { worker, message, io, state, advance } = imageAgent();
  worker.receive(message('unconfirmed', { content })); await worker.idle();
  expect(io.answer).toHaveBeenCalledTimes(1); expect(io.image).not.toHaveBeenCalled();
  expect(state.images || 0).toBe(0); expect(state.tokens).toBe(100); expect(state.lastImageAt).toBeUndefined();
  expect(io.send.mock.calls[0][1]).toContain('请直接说明要画的主体和场景');
  advance(60001);
  worker.receive(message('confirmed', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(1); expect(state.images).toBe(1);
});

test('image quota is durable before the paid tool and the artifact is archived before a single media reply', async () => {
  const { worker, message, io, state, saved } = imageAgent();
  io.image.mockImplementation(async () => {
    expect(saved.some(snapshot => snapshot.images === 1 && snapshot.tokens === QQ_LIMITS.reservation)).toBe(true);
    return { file: 'image.png', model: images.model, sha256: 'a'.repeat(64), prompt: 'scene' };
  });
  io.send.mockImplementation(async (_request, _text, image) => {
    expect(io.record.mock.calls.some(([, update]) => update.image?.sha256 === image?.sha256)).toBe(true);
  });
  worker.receive(message('image', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成三理在月球上的图片` })); await worker.idle();
  expect(state.images).toBe(1); expect(io.send).toHaveBeenCalledTimes(1);
});

test('sending checkpoint preserves packed source hashes without truncating media delivery', async () => {
  const f = imageAgent();
  const sourceHashes = Array.from({ length: 40 }, (_, index) => index.toString(16).padStart(64, '0'));
  const image: QQImageResult = {
    file: 'image.gif', model: images.model, sha256: 'a'.repeat(64), prompt: 'scene', sourceHashes, format: 'gif'
  };
  f.io.image.mockResolvedValue(image);
  f.worker.receive(f.message('image', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await f.worker.idle();
  const sending = f.io.record.mock.calls.find(([, update]) => update.status === 'sending' && update.image);
  expect(sending?.[1].image).toEqual({ sha256: image.sha256, prompt: image.prompt, sourceHashes, format: 'gif' });
  expect(f.io.send).toHaveBeenCalledWith(expect.anything(), expect.any(String), image);
  expect(f.state.paused).toBe(false);
});

test('personal image window admits the configured count and refuses the next tool call', async () => {
  const { worker, message, io, state, advance } = imageAgent();
  for (let i = 0; i <= windowImages; i++) {
    advance(60001); worker.receive(message(`image-${i}`, { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  }
  const user = qqRequest(message(), io.now())!.user;
  const firstStart = state.users[user].imageStarts[0];
  const retryAt = Math.ceil((firstStart + QQ_IMAGE_LIMITS.userWindowMs) / 60000) * 60000;
  const clock = new Date(retryAt + 8 * 3600000).toISOString().slice(11, 16);
  expect(io.image).toHaveBeenCalledTimes(windowImages); expect(state.images).toBe(windowImages);
  expect(state.paused).toBe(false); expect(io.send.mock.calls[windowImages][1]).toBe(`你生太多了，请在${clock}后再尝试吧～`);
});

test.each([-1, 0])('image window expires exactly at five hours (offset %i ms)', async offset => {
  const { worker, message, io, state } = imageAgent();
  const user = qqRequest(message(), epoch)!.user;
  state.day = '2026-10-28'; state.images = 10;
  state.users[user] = { count: 0, starts: [], images: 10, imageStarts: Array(windowImages).fill(epoch - QQ_IMAGE_LIMITS.userWindowMs - offset) };
  worker.receive(message('boundary', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(offset === 0 ? 1 : 0);
  expect(state.users[user].images).toBe(offset === 0 ? 11 : 10);
});

test('daily counts reset at Shanghai midnight while image windows survive cleanup', async () => {
  const { worker, message, io, state, advance } = imageAgent();
  const user = qqRequest(message(), epoch)!.user;
  const midnight = Date.parse('2026-10-28T16:00:00Z');
  state.day = '2026-10-28'; state.images = 300;
  state.users[user] = { count: 0, starts: [], images: 30, imageStarts: Array(windowImages).fill(midnight - 60000) };
  advance(midnight - epoch);
  worker.receive(message('midnight', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).not.toHaveBeenCalled(); expect(state.images).toBe(0); expect(state.users[user].imageStarts).toHaveLength(windowImages);
  advance(QQ_IMAGE_LIMITS.userWindowMs);
  worker.receive(message('expired', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(1); expect(state.users[user].images).toBe(1);
});

test.each(['daily', 'global'])('image %s gate reports its actual cause without reserving an image', async gate => {
  const { worker, message, io, state } = imageAgent();
  const user = qqRequest(message(), epoch)!.user;
  state.day = '2026-10-28'; state.images = gate === 'global' ? 300 : 0;
  state.users[user] = { count: 0, starts: [], images: gate === 'daily' ? 30 : 0 };
  worker.receive(message(gate, { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).not.toHaveBeenCalled(); expect(state.users[user].imageStarts).toEqual([]);
  expect(io.send.mock.calls[0][1]).toContain(gate === 'daily' ? '你今天的生图次数用完了' : gate === 'global' ? '今天大家的生图次数用完了' : '全局生图启动间隔');
});

test('global capacity admits the 300th image and blocks another user', async () => {
  const { worker, message, io, state, advance } = imageAgent();
  state.day = '2026-10-28'; state.images = 299;
  worker.receive(message('last', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle(); advance(60001);
  worker.receive(message('full', { senderId: 'member-b', content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(1); expect(state.images).toBe(300); expect(io.send.mock.calls[1][1]).toBe('今天大家的生图次数用完了，请在明天00:00后再尝试吧～');
});

test.each(['rewrite', 'failure'] as const)('personal image limit reached during planning survives model %s and preserves the quota', async mode => {
  const { worker, message, io, state } = imageAgent();
  const user = qqRequest(message(), epoch)!.user;
  state.day = '2026-10-28'; state.images = 10;
  const imageStarts = Array(windowImages).fill(epoch - 60000);
  state.users[user] = { count: 0, starts: [], images: 10, imageStarts: [] };
  io.answer.mockImplementation(async (request, _signal, execute) => {
    state.users[user].imageStarts = [...imageStarts];
    const result = await execute!({ mode: 'create', instruction: request.text, characters: [] });
    expect(result.status).toBe('blocked');
    if (mode === 'failure') throw new Error('model failed after reading the limit');
    return { text: '没通过审核，生不出来。', tokens: 100 };
  });
  worker.receive(message('limited', { content: '画一只橘猫' })); await worker.idle();
  expect(io.send.mock.calls[0][1]).toBe('你生太多了，请在14:59后再尝试吧～');
  expect(io.report).toHaveBeenCalledWith({ event: 'qq_image_limited', scope: 'group',
    requestId: qqRequest(message('limited', { content: '画一只橘猫' }), epoch)!.key,
    imageLimit: { reason: 'user_window', retryAt: epoch - 60000 + QQ_IMAGE_LIMITS.userWindowMs } });
  expect(io.image).not.toHaveBeenCalled(); expect(state.images).toBe(10);
  expect(state.users[user].images).toBe(10); expect(state.users[user].imageStarts).toEqual(imageStarts);
  expect(state.lastImageAt).toBeUndefined();
  expect(io.answer).toHaveBeenCalledTimes(1);
});

test('personal image quotas apply across groups and remain independent between members', async () => {
  const { worker, message, io, state } = imageAgent();
  const user = qqRequest(message(), epoch)!.user;
  state.day = '2026-10-28'; state.images = 10;
  state.users[user] = { count: 0, starts: [], images: 10, imageStarts: Array(windowImages).fill(epoch - 60000) };
  worker.receive(message('other-group', { groupOpenid: 'group-b', content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).not.toHaveBeenCalled();
  worker.receive(message('other-member', { senderId: 'member-b', content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(1); expect(state.users[user].images).toBe(10);
});

test('image failures spend one reservation, remain visible and cannot trigger another paid call', async () => {
  const { worker, message, io, state } = imageAgent();
  io.image.mockRejectedValue(new Error('private image diagnostics'));
  io.answer.mockImplementation(async (request, _signal, execute) => {
    const first = await execute!({ mode: 'create', instruction: request.text, characters: [] });
    const second = await execute!({ mode: 'create', instruction: '另一张图片', characters: [] });
    expect(second.status).toBe('blocked'); return { text: first.message, tokens: 100 };
  });
  worker.receive(message('image', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(io.image).toHaveBeenCalledTimes(1); expect(state.images).toBe(1); expect(io.send.mock.calls[0][2]).toBeUndefined();
  expect(io.record.mock.calls.some(([, update]) => update.error === 'image_failed')).toBe(true);
  expect(JSON.stringify(io.report.mock.calls)).not.toContain('private image diagnostics');
});

test.each([
  ['image_sexual' as const, '太色了，生不出来，换张图或换个要求试试。'],
  ['image_moderation' as const, '这个要求过不了审核，换张图或换个要求试试。'],
])('synchronous image %s failures report the short cause and retain the spent reservation', async (code, reply) => {
  const { worker, message, io, state } = imageAgent();
  io.image.mockRejectedValue(qqFailure('image_http', code, { httpStatus: 400 }));
  worker.receive(message('image', { content: '生成星空图片' })); await worker.idle();
  expect(io.send.mock.calls[0][1]).toBe(reply);
  expect(io.image).toHaveBeenCalledTimes(1); expect(state.images).toBe(1);
  expect(io.record.mock.calls.some(([, update]) => update.failure?.code === code)).toBe(true);
});

test('synchronous upstream HTTP failures return the safe status cause', async () => {
  const { worker, message, io } = imageAgent();
  io.image.mockRejectedValue(qqFailure('image_http', 'http_error', { httpStatus: 503 }));
  worker.receive(message('image', { content: '生成星空图片' })); await worker.idle();
  expect(io.send.mock.calls[0][1]).toContain('图片上游服务返回 HTTP 503');
});

test('image checkpoint failure pauses before a paid tool and prevents replying', async () => {
  const { worker, message, io, state } = imageAgent();
  io.save.mockImplementation(async () => { if (state.images) throw new Error('disk full'); });
  worker.receive(message('image', { content: `${QQ_IMAGE_CONFIRM_PREFIX}生成星空图片` })); await worker.idle();
  expect(state.paused).toBe(true); expect(io.image).not.toHaveBeenCalled(); expect(io.send).not.toHaveBeenCalled();
});

test('background admission reserves once and a later pickup bypasses model and image quotas', async () => {
  const f = imageAgent();
  const enqueue = jest.fn<Promise<QQImageToolResult>, [QQRequest, QQImageCommand]>(async () => ({ status: 'pending', message: '图片任务已接收，稍后再次艾特领取。' }));
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, enqueueImage: enqueue });
  f.io.answer.mockImplementation(async (request, _signal, execute) => {
    await execute!({ mode: 'create', instruction: request.text, characters: [] });
    return { text: '图片已经画好啦', tokens: 100 };
  });
  worker.receive(f.message('original', { content: '生成星空图片' })); await worker.idle();
  expect(enqueue).toHaveBeenCalledTimes(1); expect(f.io.image).not.toHaveBeenCalled();
  expect(f.state.images).toBe(1); expect(f.io.send.mock.calls[0][1]).toContain('已接收');
  f.advance(360000);
  f.io.pendingImage.mockResolvedValueOnce({ text: '上次的图片生成完成', image: { file: 'pickup.png', model: images.model, sha256: 'b'.repeat(64), prompt: 'scene' } });
  worker.receive(f.message('pickup', { content: '' })); await worker.idle();
  expect(f.state.images).toBe(1); expect(f.state.tokens).toBe(100); expect(f.io.answer).toHaveBeenCalledTimes(1);
  expect(f.io.send.mock.calls[1][2]?.file).toBe('pickup.png');
  expect(f.io.record.mock.calls.some(([, update]) => update.image?.sha256 === 'b'.repeat(64))).toBe(true);
});

test('a fast durable image is sent on the original mention instead of forcing a second mention', async () => {
  const f = imageAgent();
  const image = { file: 'ready.png', model: images.model, sha256: 'b'.repeat(64), prompt: 'scene' };
  const waitImage = jest.fn(async () => { f.advance(68000); return { text: '图片生成完成。', image }; });
  const enqueueImage = jest.fn(async () => ({ status: 'pending' as const, message: '后台生成，请再次艾特领取。' }));
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, ...{ waitImage, enqueueImage } });
  worker.receive(f.message('fast', { content: '生成星空图片' })); await worker.idle();
  expect(waitImage).toHaveBeenCalledTimes(1); expect(f.io.send).toHaveBeenCalledWith(expect.anything(), '图片生成完成。', image);
  expect(f.io.send).toHaveBeenCalledTimes(1); expect(enqueueImage).toHaveBeenCalledTimes(1); expect(f.io.image).not.toHaveBeenCalled();
  expect(f.state.images).toBe(1); expect(f.state.tokens).toBe(100);
  expect(f.io.record.mock.calls.some(([, update]) => update.image?.sha256 === image.sha256)).toBe(true);
});

test('only a slow image falls back, with queue and model time deducted and twenty seconds left for sending', async () => {
  const f = imageAgent();
  const waitImage = jest.fn(async (_request: QQRequest, _signal: AbortSignal, waitMs: number) => { f.advance(waitMs); return undefined; });
  const enqueueImage = jest.fn(async () => ({ status: 'pending' as const, message: '后台生成，请再次艾特领取。' }));
  f.io.answer.mockImplementation(async (request, _signal, execute) => {
    f.advance(45000); const result = await execute!({ mode: 'create', instruction: request.text, characters: [] });
    return { text: result.message, tokens: 100 };
  });
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, waitImage, enqueueImage });
  worker.receive(f.message('slow', { content: '生成星空图片' })); f.advance(30000); await worker.idle();
  expect(waitImage.mock.calls[0][2]).toBe(145000);
  expect(f.io.send.mock.calls[0][1]).toContain('再次艾特'); expect(f.io.send.mock.calls[0][2]).toBeUndefined();
  expect(f.io.send).toHaveBeenCalledTimes(1); expect(f.state.images).toBe(1);
  expect(f.io.report).toHaveBeenCalledWith(expect.objectContaining({ event: 'qq_image_deferred', elapsedMs: 220000 }));
});

test('a wait checkpoint failure pauses without sending a misleading acceptance or image', async () => {
  const f = imageAgent();
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io,
    enqueueImage: async () => ({ status: 'pending', message: 'pending' }), waitImage: async () => { throw new Error('disk full'); } });
  worker.receive(f.message('failure', { content: '生成星空图片' })); await worker.idle();
  expect(f.state.paused).toBe(true); expect(f.io.send).not.toHaveBeenCalled(); expect(f.io.image).not.toHaveBeenCalled();
});

test('stopping during the reply wait suppresses any send', async () => {
  const f = imageAgent();
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io,
    enqueueImage: async () => ({ status: 'pending', message: 'pending' }), waitImage: async (_request, signal) => {
      worker.stop(); expect(signal.aborted).toBe(true); return undefined;
    } });
  worker.receive(f.message('stop', { content: '生成星空图片' })); await worker.idle();
  expect(f.io.send).not.toHaveBeenCalled(); expect(f.state.images).toBe(1);
});

test('empty-mention pickup does not consume model or image budget even when the daily model budget is exhausted', async () => {
  const f = setup({ images }); f.state.day = '2026-10-28'; f.state.tokens = config.dailyTokenBudget;
  f.io.pendingImage.mockResolvedValue({ text: '上一张图还在后台生成' });
  f.worker.receive(f.message('waiting', { content: '' })); await f.worker.idle();
  expect(f.io.answer).not.toHaveBeenCalled(); expect(f.io.image).not.toHaveBeenCalled();
  expect(f.state.tokens).toBe(config.dailyTokenBudget); expect(f.state.images || 0).toBe(0);
  expect(f.io.send.mock.calls[0][1]).toContain('后台生成');
});

test('background capacity rejection happens before image quota reservation', async () => {
  const f = imageAgent(); f.io.imageAdmission.mockReturnValue('后台已有两张图在生成');
  f.worker.receive(f.message('full', { content: '生成星空图片' })); await f.worker.idle();
  expect(f.io.image).not.toHaveBeenCalled(); expect(f.state.images || 0).toBe(0);
  expect(f.io.send.mock.calls[0][1]).toContain('两张图');
});

test('background journal admission failure pauses before sending an acknowledgement', async () => {
  const f = imageAgent();
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, enqueueImage: async () => { throw new Error('disk full'); } });
  worker.receive(f.message('image', { content: '生成星空图片' })); await worker.idle();
  expect(f.state.paused).toBe(true); expect(f.io.send).not.toHaveBeenCalled(); expect(f.io.image).not.toHaveBeenCalled();
});

test.each(['生成星空图片', '生成小岁散步的视频', '确认生成视频'])('explicit media commands acknowledge after admission and before planning: %s', async content => {
  const f = setup({ images, videos: { enabled: true, queuePath: 'queue.json', voices: [] } });
  const events: string[] = [];
  const acknowledge = jest.fn(async () => { expect(f.saved.length).toBeGreaterThan(0); events.push('ack'); return true; });
  f.io.answer.mockImplementation(async () => { events.push('answer'); return '正在处理'; });
  const worker = new QQWorker({ ...config, images, videos: { enabled: true, queuePath: 'queue.json', voices: [] } }, f.state, { ...f.io, acknowledge });
  worker.receive(f.message('media', { content })); await worker.idle();
  expect(events).toEqual(['ack', 'answer']); expect(acknowledge).toHaveBeenCalledTimes(1);
  expect(f.io.send).toHaveBeenCalledTimes(1);
});

test.each(['user_window', 'user_daily', 'global_daily', 'capacity'] as const)
('known image %s rejection sends only the refusal before any progress or model call', async gate => {
  const f = imageAgent();
  const acknowledge = jest.fn(async () => true);
  const user = qqRequest(f.message(), epoch)!.user;
  f.state.day = '2026-10-28';
  f.state.users[user] = { count: 0, starts: [], images: gate === 'user_daily' ? images.userDailyLimit : 0,
    imageStarts: gate === 'user_window' ? Array(windowImages).fill(epoch - 60000) : [] };
  f.state.images = gate === 'global_daily' ? images.dailyLimit : 0;
  if (gate === 'capacity') f.io.imageAdmission.mockReturnValue('后台已有两张图在生成，请稍后再试。');
  const before = structuredClone(f.state);
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, acknowledge });
  worker.receive(f.message('known-limit', { content: '生成岁几躺床上双脚分叉挖矿的图' }));
  await worker.idle();
  expect(acknowledge).not.toHaveBeenCalled(); expect(f.io.answer).not.toHaveBeenCalled();
  expect(f.io.image).not.toHaveBeenCalled(); expect(f.io.send).toHaveBeenCalledTimes(1);
  expect(f.io.send.mock.calls[0][1]).toBe(gate === 'user_window' ? '你生太多了，请在14:59后再尝试吧～' :
    gate === 'user_daily' ? '你今天的生图次数用完了，请在明天00:00后再尝试吧～' :
    gate === 'global_daily' ? '今天大家的生图次数用完了，请在明天00:00后再尝试吧～' :
    '后台已有两张图在生成，请稍后再试。');
  expect(f.state.tokens).toBe(before.tokens); expect(f.state.images).toBe(before.images);
  expect(f.state.users[user]).toEqual(before.users[user]);
  expect(f.state.paused).toBe(false);
});

test('image cooldown does not block video progress, chat, help or an existing result pickup', async () => {
  const f = setup({ images, videos: { enabled: true, queuePath: 'queue.json', voices: [] } });
  const acknowledge = jest.fn(async () => true);
  f.state.lastImageAt = epoch - 1000;
  const worker = new QQWorker({ ...config, images, videos: { enabled: true, queuePath: 'queue.json', voices: [] } }, f.state, { ...f.io, acknowledge });
  for (const [index, content] of ['生成小岁散步的视频', '你好', '怎么生成图片'].entries()) {
    worker.receive(f.message(`unaffected-${index}`, { content })); await worker.idle();
  }
  f.io.collectImage.mockResolvedValueOnce({ text: '图片已生成', image: { file: 'image.png', model: images.model, sha256: 'a'.repeat(64), prompt: 'scene' } });
  f.io.answer.mockImplementationOnce(async (_request, _signal, _execute, tasks) => (await tasks!.collect()).message);
  worker.receive(f.message('existing-result', { content: '领取图片' })); await worker.idle();
  expect(acknowledge).toHaveBeenCalledTimes(1); expect(f.io.answer).toHaveBeenCalledTimes(4);
  expect(f.io.send).toHaveBeenCalledTimes(4); expect(f.io.imageAdmission).not.toHaveBeenCalled();
  expect(f.io.send.mock.calls.at(-1)?.[2]?.file).toBe('image.png');
});

test.each(['你好', '怎么生成图片', '不要生成视频'])('ordinary chat and media help have no progress notice: %s', async content => {
  const f = setup({ images }); const acknowledge = jest.fn(async () => true);
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, acknowledge });
  worker.receive(f.message('chat', { content })); await worker.idle();
  expect(acknowledge).not.toHaveBeenCalled();
});

test('an uncertain progress send stops before paid planning and the final answer', async () => {
  const f = setup({ images });
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, acknowledge: async () => { throw new Error('send uncertain'); } });
  worker.receive(f.message('media', { content: '生成星空图片' })); await worker.idle();
  expect(f.state.paused).toBe(true); expect(f.io.answer).not.toHaveBeenCalled(); expect(f.io.send).not.toHaveBeenCalled();
});

test('ordinary explicit image submissions return queue receipts immediately despite pending images and five recent text starts', async () => {
  const f = imageAgent(); f.state.day = '2026-10-28'; f.state.starts = Array(5).fill(epoch); f.state.lastImageAt = epoch;
  const enqueueImage = jest.fn(async () => ({ status: 'pending' as const, background: true, message: '图片已排队，目前第2位，预计约3分钟后开始生成。' }));
  const waitImage = jest.fn(async () => undefined);
  f.io.pendingImage.mockResolvedValue({ text: '上一张还在生成' });
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, enqueueImage, waitImage });
  worker.receive(f.message('new-image', { content: '生成星空图片' })); await worker.idle();
  expect(() => validateQQState(f.state, '900000001')).not.toThrow();
  expect(enqueueImage).toHaveBeenCalledTimes(1); expect(waitImage).not.toHaveBeenCalled(); expect(f.io.pendingImage).not.toHaveBeenCalled();
  expect(f.io.send.mock.calls[0][1]).toContain('第2位');
});

test('a queue filling during model preparation returns the exact refusal without spending image quota', async () => {
  const f = imageAgent(); f.state.day = '2026-10-28';
  const enqueueImage = jest.fn(async () => ({ status: 'blocked' as const, message: '生图排队满了（最多20张），请稍后再试。' }));
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, enqueueImage });
  worker.receive(f.message('full-during-prepare', { content: '生成星空图片' })); await worker.idle();
  const user = qqRequest(f.message(), epoch)!.user;
  expect(f.state.images).toBe(0); expect(f.state.users[user].images).toBe(0); expect(f.state.users[user].imageStarts).toEqual([]);
  expect(f.io.send.mock.calls[0][1]).toContain('排队满了');
});

test('rapid image submissions use the twenty-item inbound capacity while ordinary chatter remains bounded', async () => {
  const f = setup({ images });
  for (let i = 0; i < 20; i++) expect(f.worker.receive(f.message(`burst-${i}`, { content: '生成星空图片' }))).toBe(true);
  expect(f.worker.receive(f.message('overflow', { content: '生成星空图片' }))).toBe(false);
  f.worker.stop(); await f.worker.idle();
});

test.each(['sent', 'rejected', 'unknown'])('a %s query notice is reserved once and never mistaken for the final answer', async outcome => {
  const f = setup();
  const events: string[] = [];
  const acknowledge: NonNullable<QQWorkerIO['acknowledge']> = async (request, text) => sendQQProgress(request, text, f.state, {
    ...f.io, stopping: () => false, send: async message => {
      events.push(message);
      expect(f.state.receipts[request.key]).toMatchObject({ replies: 1, status: 'sending' });
      if (outcome === 'unknown') throw new Error('uncertain');
      if (outcome === 'rejected') throw new QQSendRejectedError(304023);
      return { id: 'progress' };
    }
  });
  f.io.answer.mockImplementation(async (_request, _signal, _image, _tasks, _media, progress) => {
    events.push('plan');
    await progress!({ topic: '录播时长', seconds: 20 });
    events.push('read');
    await progress!({ topic: '弹幕统计', seconds: 30 });
    return '根据录播记录查到的结果。';
  });
  f.io.send.mockImplementation(async (_, text) => { events.push(text); });
  const worker = new QQWorker(config, f.state, { ...f.io, acknowledge });
  worker.receive(f.message('stats', { content: '请对比今年和去年的时长' }));
  await worker.idle();
  const receipt = Object.values(f.state.receipts)[0];
  expect(events).toEqual(['plan', '正在查询录播时长，可能还需20秒。',
    ...(outcome === 'unknown' ? [] : ['read', '根据录播记录查到的结果。'])]);
  expect(f.state.paused).toBe(outcome === 'unknown');
  if (outcome === 'unknown') {
    expect(receipt.status).toBe('unknown');
    expect(f.io.record.mock.calls.at(-1)?.[1].status).toBe('unknown');
  } else {
    expect(receipt.status).toBe('sent');
    expect(f.io.sleep.mock.calls[0][0]).toBe(QQ_LIMITS.sendIntervalMs);
  }
});

test('avoids a second acknowledgement for a request already announced as media', async () => {
  const f = setup({ images });
  const acknowledge = jest.fn(async () => true);
  const worker = new QQWorker({ ...config, images }, f.state, { ...f.io, acknowledge, semanticMediaRouting: true });
  f.io.answer.mockImplementation(async (request, _signal, _image, _tasks, ready, progress) => {
    request.mediaIntent = 'image_create';
    await ready!();
    await progress!({ topic: '历史录播', seconds: 25 });
    return '结果。';
  });
  worker.receive(f.message('mixed', { content: '画张图' }));
  await worker.idle();
  expect(acknowledge).toHaveBeenCalledTimes(1);
  expect(acknowledge.mock.calls[0]).toContain('收到生图要求，正在处理。');
});
