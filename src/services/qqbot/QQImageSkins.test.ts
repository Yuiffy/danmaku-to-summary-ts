import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { Response } from 'node-fetch';
import { qqImageCharacters } from './QQImageCatalog';
import { QQImageConfig, qqImageCommandPlan, qqImagePlan, validateQQImageConfig } from './QQImagePolicy';
import { createQQImageTools } from './QQImageTools';
import { createQQAnswerer } from './QQAgent';
import { createQQImageGenerator } from './QQImage';
import { QQImageInputs } from './QQImageInputs';
import { qqRequest } from './QQPolicy';
import { qqVideoPlan } from './QQVideoPolicy';

const project = path.resolve(__dirname, '../../..');
const skins = [
  '小红帽', '小花帽', '小蓝帽', '小猫帽', '小猫帽无帽版', 'JK单马尾无外套', '地雷双马尾黑外套', '地雷长发双啾啾',
  'JK小揪揪外套', 'JK小粉帽外套玩手机', 'JK小粉帽无外套', '黑皮运动岁己露肩晒痕版', '黑皮运动岁己外套版'
];
let root: string, config: QQImageConfig;
const at = Date.parse('2026-10-30T10:00:00Z');
function request(text: string, edit = false) {
  return qqRequest({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'member', groupOpenid: 'group',
    messageId: 'skin-request', content: text, timestamp: new Date(at).toISOString(),
    ...(edit ? { attachments: [{ content_type: 'image/png', url: 'https://multimedia.nt.qq.com.cn/download?rkey=private-token' }] } : {}) }, at)!;
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-skins-'));
  config = JSON.parse(await fs.readFile(path.join(project, 'config/qqbot.example.json'), 'utf8')).images;
  await fs.mkdir(path.join(root, 'public/reference_images'), { recursive: true });
  for (const [index, skin] of config.characters!.entries()) {
    const bytes = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: index * 50, g: 50, b: 100, alpha: 1 } } }).png().toBuffer();
    await fs.writeFile(path.join(root, skin.referenceImage), bytes);
  }
  const defaultReference = config.characters!.find(item => item.skin === '小猫帽')!.referenceImage;
  await fs.mkdir(path.join(root, 'config'));
  await fs.writeFile(path.join(root, config.registryConfigPath!), JSON.stringify({ ai: { streamerRegistry: {
    sui: { displayName: '岁己SUI', aliases: ['岁己', '小岁'], referenceImages: [defaultReference], characterDescription: '岁己默认形象' },
    shiori: { displayName: '栞栞', aliases: ['栞栞'], referenceImages: ['public/reference_images/shiori.png'], characterDescription: '栞栞的独立形象' }
  } } }));
  await fs.writeFile(path.join(root, 'public/reference_images/shiori.png'), await sharp({ create: {
    width: 8, height: 8, channels: 4, background: '#ffeedd'
  } }).png().toBuffer());
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

test('the maintained QQ configuration resolves distinct skin references and keeps the default unchanged', async () => {
  expect(() => validateQQImageConfig(config)).not.toThrow();
  const characters = qqImageCharacters(root, config);
  expect(characters.filter(item => item.skin).map(item => item.skin)).toEqual(skins);
  expect(new Set(characters.map(item => item.name)).size).toBe(characters.length);
  const plan = qqImagePlan(request('生成岁己看星星的图片'), { ...config, characters });
  expect(plan.references).toEqual([config.characters!.find(item => item.skin === '小猫帽')!.referenceImage]);
  expect(plan.prompt).toContain('参考图1只用于锁定岁己SUI');
  for (const item of config.characters!) {
    const file = path.join(project, item.referenceImage);
    expect((await sharp(file).metadata()).width).toBeGreaterThan(0);
    expect((await fs.stat(file)).size).toBeLessThan(5 * 1024 * 1024);
  }
});

test.each(skins)('queries %s as a skin of 岁己 without generating or exposing file paths', async skin => {
  const render = jest.fn(), load = jest.fn();
  const tools = createQQImageTools(request('岁己有哪些皮肤参考？'), { ...config, characters: qqImageCharacters(root, config) }, load, render).tools;
  const find = tools.find(tool => tool.name === 'find_image_characters')!;
  const result = await find.execute({ query: skin });
  const outfit = config.characters!.find(item => item.skin === skin)!;
  const expected = [{ name: outfit.name, baseCharacter: '岁己SUI', skin }];
  if (skin === '小猫帽') expected.push({ name: '岁己·小猫帽无帽版', baseCharacter: '岁己SUI', skin: '小猫帽无帽版' });
  expect(result).toMatchObject({ characters: expected });
  expect(JSON.stringify(result)).not.toMatch(/reference_images|\.png|private-token/u);
  const all = await find.execute({ query: '岁己' }) as { characters: Array<{ skin?: string }>; limited: boolean };
  expect(all.limited).toBe(true);
  expect(all.characters.filter(item => item.skin).map(item => item.skin)).toEqual(skins.slice(0, 11));
  expect(await find.execute({ query: '小岁' })).toMatchObject({ characters: all.characters, limited: all.limited });
  expect(render).not.toHaveBeenCalled(); expect(load).not.toHaveBeenCalled();
});

test.each(['没帽子的小猫帽', '小猫帽去帽版', '无帽版的小猫帽'])('%s selects only the hatless reference', alias => {
  const options = { ...config, characters: qqImageCharacters(root, config) };
  const original = request(`变${alias}`, true);
  const plan = qqImageCommandPlan(original, { mode: 'edit', instruction: original.text, characters: ['岁己·小猫帽'] }, options, 1);
  expect(plan.references).toEqual(['public/reference_images/sui_cat_hat_no_hat.png']);
});

test.each(skins)('%s replaces the default reference even if the agent selects the base identity', skin => {
  const characters = qqImageCharacters(root, config), options = { ...config, characters };
  const original = request(`变岁己${skin}，保留黑白画风和构图`, true);
  const plan = qqImageCommandPlan(original, { mode: 'edit', instruction: original.text, characters: ['岁己SUI'] }, options, 1);
  const outfit = config.characters!.find(item => item.skin === skin)!;
  expect(plan.references).toEqual([outfit.referenceImage]);
  expect(plan.prompt).toContain(`参考图2只用于锁定${outfit.name}`);
  expect(plan.prompt).toContain('用户指定的皮肤是该角色的具体衣装与造型');
  expect(plan.prompt).toContain('默认保留原图的画风');
  expect(plan.prompt).not.toContain('参考图3只用于锁定岁己SUI');
});

test('黑皮运动岁己 and 运动岁己 select distinct references for images and video', async () => {
  const prior = { name: '运动岁己', aliases: ['运动岁己'], baseCharacter: '岁己SUI', skin: '运动岁己',
    referenceImage: 'public/reference_images/sui_legacy_sports.png', description: '早期运动服形象' };
  const characters = qqImageCharacters(root, { ...config, characters: [...config.characters!, prior] });
  const options = { ...config, characters };
  const find = createQQImageTools(request('查岁己参考图'), options, jest.fn(), jest.fn()).tools
    .find(tool => tool.name === 'find_image_characters')!;
  for (const [alias, name] of [
    ['运动岁己', prior.name], ['黑皮运动岁己', '黑皮运动岁己·露肩晒痕版'], ['黑皮运动岁己外套版', '黑皮运动岁己·外套版']
  ]) {
    const reference = characters.find(item => item.name === name)!.referenceImage;
    expect(await find.execute({ query: alias })).toMatchObject({ characters: [{ name }], limited: false });
    expect(qqImagePlan(request(`生成${alias}挥手的图片`), options).references).toEqual([reference]);
    expect(qqVideoPlan(`生成${alias}挥手的视频`, {
      instruction: '挥手', characters: [], voices: [], model: null, ratio: null, duration: null
    }, characters).references.map(item => item.referenceImage)).toEqual([reference]);
  }
});

test.each([
  ['小粉帽', 'JK小粉帽外套玩手机', '小粉帽无外套JK', 'JK小粉帽无外套'],
  ['地雷岁', '地雷双马尾黑外套', '地雷岁长发双啾啾', '地雷长发双啾啾'],
  ['地雷帽', '地雷双马尾黑外套', '地雷长发双啾啾', '地雷长发双啾啾']
])('%s discovers and selects one default outfit while specific names still select their own reference', async (alias, skin, specific, specificSkin) => {
  const options = { ...config, characters: qqImageCharacters(root, config) };
  const original = request(`生成${alias}看星星的图片`);
  const tools = createQQImageTools(original, options, jest.fn(), jest.fn()).tools;
  const result = await tools.find(tool => tool.name === 'find_image_characters')!.execute({ query: alias });
  expect(result).toMatchObject({ characters: [{ name: `岁己·${skin}`, skin }] });
  expect((result as { characters: unknown[] }).characters).toHaveLength(1);
  const reference = config.characters!.find(item => item.skin === skin)!.referenceImage;
  expect(qqImagePlan(original, options).references).toEqual([reference]);
  expect(qqImageCommandPlan(original, { mode: 'create', instruction: original.text, characters: [alias] }, options, 0).references)
    .toEqual([reference]);
  expect(qqImagePlan(request(`生成${specific}看星星的图片`), options).references)
    .toEqual([config.characters!.find(item => item.skin === specificSkin)!.referenceImage]);
});

test('a quoted skin alias with a preservation request reaches the normal edit tool', async () => {
  const options = { ...config, characters: qqImageCharacters(root, config) };
  const source = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#aabbcc' } }).png().toBuffer();
  const original = request('变地雷岁 保持服饰不变', true);
  original.chatContext = [{ version: 1, id: 'chat', appId: '900000001', conversation: 'c'.repeat(64), user: 'other',
    text: '聊聊衣装。', createdAt: at - 1000 }];
  const reply = (value: object) => ({ ok: true, json: async () => ({ choices: [
    { finish_reason: 'stop', message: { content: JSON.stringify(value) } }
  ] }) });
  const transport = jest.fn()
    .mockResolvedValueOnce(reply({ relatedMessageIds: [], relatedContext: [], subject: '岁己·地雷双马尾黑外套',
      requestedChanges: ['替换角色'], preserve: ['原图服饰'], excludedOtherSpeakerRequirements: [],
      needsClarification: false, clarifiedInstruction: original.text }))
    .mockResolvedValueOnce(reply({ answer: '需要确认角色吗？', basis: 'general', evidenceIds: [] }));
  const render = jest.fn(async (command) => {
    const plan = qqImageCommandPlan(original, command, options, 1);
    expect(plan.references).toEqual(['public/reference_images/sui_jirai_twintails_black_jacket.png']);
    expect(plan.prompt).toContain(original.text);
    return { status: 'pending' as const, message: '图片任务已接收。' };
  });
  const answer = createQQAnswerer({ url: 'http://127.0.0.1:1/v1/chat/completions', apiKey: 'fixture' },
    undefined, transport as any, undefined, () => createQQImageTools(original, options, async () => [source], render),
    undefined, undefined, options.characters);
  await expect(answer(original, new AbortController().signal)).resolves.toBe('图片任务已接收。');
  const organizer = JSON.parse(transport.mock.calls[0][1].body);
  expect(organizer.response_format.json_schema.name).toBe('qq_image_intent');
  expect(organizer.max_tokens).toBe(3072);
  expect(JSON.parse(organizer.messages[1].content).catalogueReplacement).toBe('岁己·地雷双马尾黑外套');
  expect(render).toHaveBeenCalledTimes(1);
});

test('one explicit skin keeps other characters and two explicitly requested skins remain distinct', () => {
  const options = { ...config, characters: qqImageCharacters(root, config) };
  const blue = config.characters!.find(item => item.skin === '小蓝帽')!.referenceImage;
  const red = config.characters!.find(item => item.skin === '小红帽')!.referenceImage;
  expect(qqImagePlan(request('生成小岁小蓝帽和栞栞散步的图片'), options).references)
    .toEqual(['public/reference_images/shiori.png', blue]);
  const plan = qqImagePlan(request('画岁己小红帽和小蓝帽同框的图片'), options);
  expect(plan.references).toEqual([red, blue]);
  expect(plan.prompt).toContain('岁己·小红帽'); expect(plan.prompt).toContain('岁己·小蓝帽');
});

test('a model-selected conflicting skin cannot override the skin explicitly requested by the user', () => {
  const original = request('变岁己小蓝帽', true);
  const plan = qqImageCommandPlan(original, { mode: 'edit', instruction: original.text, characters: ['岁己·小红帽'] },
    { ...config, characters: qqImageCharacters(root, config) }, 1);
  expect(plan.references).toEqual([config.characters!.find(item => item.skin === '小蓝帽')!.referenceImage]);
});

test.each(skins.flatMap(skin => [false, true].map(edit => ({ skin, edit }))))
('uploads only the chosen $skin reference with edit=$edit through the real multipart adapter', async ({ skin, edit }) => {
  const source = await sharp({ create: { width: 12, height: 8, channels: 4, background: '#aabbcc' } }).png().toBuffer();
  const download = jest.fn(async () => new Response(source, { headers: { 'content-type': 'image/png' } }));
  const inputs = new QQImageInputs(root, '900000001', download as any);
  const paid = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: source.toString('base64') }] })));
  const original = request(edit ? `变${skin}` : `生成岁己${skin}看星星的图片`, edit);
  await createQQImageGenerator(root, '900000001', config,
    { url: 'http://127.0.0.1:1/v1/chat/completions', apiKey: 'fake-offline' }, paid as any, inputs)(
    original, new AbortController().signal, { mode: edit ? 'edit' : 'create', instruction: original.text, characters: ['岁己SUI'] });
  const [url, init] = paid.mock.calls[0] as unknown as [string, any];
  expect(url).toContain('/images/edits');
  const parts = init.body.getBuffer().toString('latin1').split(`--${init.body.getBoundary()}`).filter((part: string) => part.includes('name="image[]"'));
  expect(parts).toHaveLength(edit ? 2 : 1);
  const outfit = config.characters!.find(item => item.skin === skin)!;
  const reference = await fs.readFile(path.join(root, outfit.referenceImage));
  expect(parts.at(-1)).toContain(reference.toString('latin1'));
  if (edit) expect(parts[0]).toContain(source.toString('latin1'));
  expect(init.body.getBuffer().toString()).toContain(`只用于锁定${outfit.name}`);
  expect(download).toHaveBeenCalledTimes(edit ? 1 : 0); expect(paid).toHaveBeenCalledTimes(1);
});

test('skin configuration rejects incomplete metadata and unknown parents', () => {
  expect(() => validateQQImageConfig({ ...config, characters: [{ ...config.characters![0], skin: undefined }] })).toThrow();
  expect(() => qqImageCharacters(root, { ...config, characters: [{ ...config.characters![0], baseCharacter: 'unknown' }] })).toThrow('Unknown QQ skin character');
});
