import sharp from 'sharp';
import { createQQAnswerer } from './QQAgent';
import { createQQImageTools } from './QQImageTools';
import { qqImageCommandPlan, type QQImageCommand } from './QQImagePolicy';
import { qqDirectedCommand, tryDirectQQImage } from './QQImageDirector';
import { qqImageQueuedInput, validQQImageQueuedInput } from './QQImageQueueInputs';
import type { QQRequest } from './QQPolicy';

const characters = ['岁己', '栞栞', '花礼', '四时小路'].map(name => ({
  name, aliases: [name], referenceImage: 'public/reference_images/' + name + '.png', description: '默认制服'
}));
const config = { enabled: true, model: 'test', quality: 'high' as const, dailyLimit: 100, userDailyLimit: 10, timeoutMs: 60000, characters };
const duo = { action: 'edit' as const, sourceIds: ['S1'], characterIds: ['C1', 'C2'], question: '',
  prompt: '左换岁己，右换栞栞，沿用拼色长袖和粉色拉链衫，保持神态和手势。' };
const signal = new AbortController().signal;
const requestFor = (text: string) => ({ text, key: 'key', user: 'user', scope: 'group', createdAt: Date.now(),
  imageInput: { urls: [], reply: 'original' } } as QQRequest);

async function replay(text: string, plan: unknown, recent = false) {
  const request = requestFor(text);
  if (recent) delete request.imageInput;
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'white' } }).png().toBuffer();
  const load = async () => [png];
  const select = jest.fn(async (id: string) => { request.imageInput = { urls: [], reply: id }; });
  const read = jest.fn(async () => ({ limited: false, images: [{ id: 'trusted', available: true, preview: png,
    speaker: 'current_user' as const, text: '原图', createdAt: request.createdAt - 1 }] }));
  const transport = jest.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    expect(body.response_format.json_schema.name).toBe('qq_image_director');
    expect(init.body).not.toContain('public/reference_images');
    if (request.imageInput || recent) expect(init.body).toContain('image_url');
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(plan) }, finish_reason: 'stop' }] }) };
  });
  const submit = jest.fn(async (command: QQImageCommand) => {
    expect(command.directed).toBe(true);
    return { status: 'pending' as const, message: '已排队' };
  });
  const answer = createQQAnswerer({ url: 'http://localhost/v1/chat/completions', apiKey: 'test' }, undefined,
    transport as any, undefined, () => createQQImageTools(request, config, load, submit),
    undefined, undefined, characters, undefined, undefined, { load, recent: { read, select } });
  const receipt = await answer(request, signal);
  expect(transport).toHaveBeenCalledTimes(1);
  return { request, receipt, submit, read, select };
}

test.each(['变岁己栞栞', '左换岁己右换栞栞呀', '变岁己和栞栞，保持参考图服装，服装可以变合适的配色'])('one visual plan and one queued edit for %s', async text => {
  const { request, receipt, submit, read } = await replay(text, duo);
  expect(read).not.toHaveBeenCalled();
  expect(receipt).toBe('已排队');
  expect(submit).toHaveBeenCalledTimes(1);
  const queued = qqImageQueuedInput(request, submit.mock.calls[0][0], ['a'.repeat(64)]);
  expect(validQQImageQueuedInput(queued, request.key, request.user)).toBe(true);
  const plan = qqImageCommandPlan(queued.request, queued.command, config, 1);
  expect(plan.references).toEqual(characters.slice(0, 2).map(c => c.referenceImage));
  expect(plan.prompt).toContain('图1=待编辑原图，图2=岁己，图3=栞栞');
  expect(plan.prompt).toContain(duo.prompt);
  expect(plan.prompt).not.toMatch(/默认制服|用户创作要求/);
});

test('bind selected recent source before submission', async () => {
  const { select, request, submit } = await replay('变岁己和栞栞，保持参考图服装', duo, true);
  expect(select).toHaveBeenCalledWith('trusted');
  expect(request.mediaIntent).toBe('image_edit');
  expect(submit).toHaveBeenCalledTimes(1);
});

test('unknown middle name stays in text without invented references', async () => {
  const prompt = '左中右依次换成花礼、雨纪、四时小路';
  const { submit } = await replay('左中右变 花礼 雨纪 四时小路', { ...duo, characterIds: ['C3', 'C4'], prompt });
  expect(submit).toHaveBeenCalledWith({ mode: 'edit', directed: true, characters: ['花礼', '四时小路'], instruction: prompt });
});

test('unclear target does not submit', async () => {
  const { receipt, submit } = await replay('变岁己', { action: 'clarify', sourceIds: [], characterIds: [], question: '换左边还是右边？', prompt: '' });
  expect(receipt).toBe('换左边还是右边？');
  expect(submit).not.toHaveBeenCalled();
});

test('reject invented material, omitted sources and unsolicited changes', async () => {
  expect(() => qqDirectedCommand({ ...duo, characterIds: ['C99'] }, characters, ['S1'])).toThrow();
  expect(() => qqDirectedCommand(duo, characters, ['S1', 'S2'])).toThrow();
  await expect(replay('变岁己栞栞', { ...duo, characterIds: ['C3'] })).rejects.toThrow();
  const load = jest.fn();
  for (const text of ['不要变岁己，只问一下怎么用', '发我岁己立绘', '生成岁己的GIF动图']) {
    expect(await tryDirectQQImage(requestFor(text), characters, { load, recent: { read: jest.fn(), select: jest.fn() } }, jest.fn(), signal)).toBeUndefined();
  }
  expect(load).not.toHaveBeenCalled();
});
