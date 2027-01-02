import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { Response } from 'node-fetch';
import { Readable } from 'stream';
import { createQQImageGenerator } from './QQImage';
import { qqCanvasSize, qqRequestedCanvas } from './QQImageSize';
import { createQQImageTools } from './QQImageTools';
import { QQImageConfig, QQ_IMAGE_CONFIRM_PREFIX, QQ_IMAGE_SOURCE_REPLY, qqImageCommandForRequest, qqImageCommandPlan, qqImageCommandReply, qqImageConfirmationReply, qqImagePlan, qqImageReferenceCreationRequested, qqImageReferenceRequested, qqImageRecoveryRequested, qqImageRequested, validateQQImageConfig } from './QQImagePolicy';
import { qqImageCharacters } from './QQImageCatalog';
import { qqImageLongComicRequested, qqImagePickupRequested, qqResolveImageCharacter } from './QQImagePolicy';
import { qqDigest, qqRequest } from './QQPolicy';
import { QQRecords } from './QQRecords';
import { AdminQQRecords } from '../admin/AdminQQRecords';

let root: string;
const options: QQImageConfig = { enabled: true, model: 'gpt-image-2.5-sunburst', quality: 'high', dailyLimit: 20, userDailyLimit: 3, timeoutMs: 180000,
  characters: [{ name: '岁己', aliases: ['岁己', '小岁', 'sui'], description: '白发红瞳', referenceImage: 'public/reference_images/sui.png' },
    { name: '栞栞', aliases: ['栞栞', '小栞'], description: '黄色头发', referenceImage: 'public/reference_images/shiori.png' }] };
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-image-')); fs.mkdirSync(path.join(root, 'public/reference_images'), { recursive: true }); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const request = (text: string) => qqRequest({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'member', groupOpenid: 'group',
  messageId: 'message', content: text, timestamp: '2026-10-28T02:00:00Z' }, Date.parse('2026-10-28T02:00:00Z'))!;

const confirmedRequest = (text: string) => request(`${QQ_IMAGE_CONFIRM_PREFIX}${text}`);

test.each([
  ['把这批图变成长图漫画', true], ['把这组图做成条漫', true], ['生成一张竖版漫画', true],
  ['不要长漫，保留单幅图', false], ['不要竖版漫画', false], ['把这些照片拼成长图', false]
])('long-comic layout follows explicit comic intent: %s', (text, expected) => {
  expect(qqImageLongComicRequested(text as string)).toBe(expected);
});

test.each(['生成岁己和栞栞在wwe赛场上大战的图片', '确认按描述生图:岁己和栞栞在WWE风格摔角赛场上对战的画面'])
('a direct drawing request or compatible prefix authorizes creation: %s', text => {
  const original = request(text);
  expect(qqImageConfirmationReply(original, options)).toBeUndefined();
  const plan = qqImagePlan(original, options);
  expect(plan.references).toEqual(options.characters!.map(character => character.referenceImage));
  expect(plan.prompt).toContain(text.replace(/^确认按描述生图:/u, ''));
});

test('image configuration accepts a global daily capacity of 300 and rejects an excess or fractional capacity', () => {
  expect(() => validateQQImageConfig({ ...options, dailyLimit: 300, userDailyLimit: 30 })).not.toThrow();
  for (const dailyLimit of [301, 300.5]) expect(() => validateQQImageConfig({ ...options, dailyLimit })).toThrow('Invalid QQ image configuration');
  expect(() => validateQQImageConfig({ ...options, gifModel: 'gpt-image-2.6' })).toThrow('Invalid QQ image configuration');
});

test('direct requests can draw unfamiliar characters without vouching for their identities', () => {
  const unknown = request('生成一张森亚露露卡抱向主视角的图');
  expect(qqImageConfirmationReply(unknown, options)).toBeUndefined();
  const mixed = qqImagePlan(request('生成小岁和森亚露露卡一起吃冰淇淋的图片'), options);
  expect(mixed.references).toEqual([options.characters![0].referenceImage]);
  expect(mixed.prompt).toContain('外观未经核实');
  const confirmed = qqImagePlan(confirmedRequest(unknown.text), options);
  expect(confirmed.references).toEqual([]); expect(confirmed.prompt).toContain(unknown.text);
  expect(confirmed.prompt).not.toContain(QQ_IMAGE_CONFIRM_PREFIX);
});

test.each(['确认按描述生图：', '不要确认按描述生图：画森亚露露卡', '“确认按描述生图：画森亚露露卡”是什么意思', '确认生图'])
('empty, negated, quoted or incomplete confirmation cannot authorize an image: %s', text => {
  expect(qqImageConfirmationReply(request(text), options)).toBeDefined();
});

test('a model cannot turn chatter into paid creation or create image artifacts', async () => {
  const transport = jest.fn();
  const generate = createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport);
  await expect(generate(request('生成图片这个功能怎么用'), new AbortController().signal)).rejects.toMatchObject({ diagnostic: { stage: 'image_prepare' } });
  await expect(generate(request('不要生成星空图片'), new AbortController().signal,
    { mode: 'create', instruction: '模型声称用户已经确认', characters: [] })).rejects.toMatchObject({ diagnostic: { stage: 'image_prepare' } });
  expect(transport).not.toHaveBeenCalled(); expect(fs.existsSync(path.join(root, 'data'))).toBe(false);
});

test('agent creation cannot omit known references explicitly named by the user', async () => {
  const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: '#aaccee' } }).png().toBuffer();
  for (const character of options.characters!) fs.writeFileSync(path.join(root, character.referenceImage), png);
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] })));
  const generate = createQQImageGenerator(root, '900000001', options,
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any);
  const result = await generate(request('画小岁和栞栞在月球上'), new AbortController().signal,
    { mode: 'create', instruction: '月球合影', characters: [] });
  expect(result.prompt).toContain('参考图1只用于锁定岁己'); expect(result.prompt).toContain('参考图2只用于锁定栞栞');
  expect((transport.mock.calls[0] as unknown as [string])[0]).toContain('/images/edits');
});

test('accepts common drawing requests without treating ordinary chat as image creation', () => {
  for (const text of ['画一个星汐', '给我画小岁', '画张七海', '生成三理穿宇航服的图片']) expect(qqImageRequested(text)).toBe(true);
  for (const text of ['今天聊什么', '三理昨天画画了吗']) expect(qqImageRequested(text)).toBe(false);
});
test.each(['发我一张小花帽立绘', '请把岁己的参考原图发我', '给我小蓝帽的设定图', '来个岁己jk玩手机立绘'])('catalogue image delivery does not enter image generation: %s', text => {
  expect(qqImageReferenceRequested(text)).toBe(true);
  expect(qqImageRequested(text)).toBe(false);
  const tools = createQQImageTools({ ...request(text), mediaIntent: 'image_create' }, options, jest.fn(), jest.fn()).tools;
  expect(tools.some(tool => tool.name === 'generate_image')).toBe(false);
});
test('recognizes explicit previous-image recovery without treating refusal as a resend request', () => {
  for (const text of ['收图', '取图', '领取上一张图片', '那你把上一张结果发我呀', '发我上次的图']) expect(qqImageRecoveryRequested(text)).toBe(true);
  for (const text of ['不要发图', '不用发图', '别把上一张图发我', '上一张图怎么样']) expect(qqImageRecoveryRequested(text)).toBe(false);
});
test('only explicit pickup or image progress queries may interrupt ordinary chat', () => {
  for (const text of ['', '收图', '领取图片', '那你把上一张结果发我呀', '图画好了吗', '查询图片进度', '帮我查一下上一张图的进度',
    '图片生成完了没？', '生图任务状态如何', '图还在排队吗', '还有多久', '好了吗', '进度呢']) expect(qqImagePickupRequested(text)).toBe(true);
  for (const text of ['今天minimax和智谱和nvidia和amd怎么样', '你好', '这张图里有什么', '上一张图怎么样', '图片生成模型有哪些',
    '生成图片的进度查询怎么用', '不要发图', '先不用收图，今天有什么新闻', '帮我看看']) expect(qqImagePickupRequested(text)).toBe(false);
});
test('combines matched character references with user scene, without matching English substrings', () => {
  const plan = qqImagePlan(confirmedRequest('生成小岁和小栞一起吃冰淇淋的图片'), options);
  expect(plan.references).toEqual(options.characters!.map(item => item.referenceImage));
  expect(plan.prompt).toContain('一起吃冰淇淋'); expect(plan.prompt).toContain('白发红瞳'); expect(plan.prompt).toContain('黄色头发');
  expect(qqImagePlan(confirmedRequest('生成 a red suit 的图片'), options).references).toEqual([]);
});
test.each(['变岁己', '变小岁', '请帮我变栞栞', '换成栞栞', '把图里的角色换成岁己', '将这组图里的角色全部换成岁己',
  '变,女主变岁己', '变 岁己 保持原图服饰不变', '变 岁己 保留原图姿势。'])
('replacement shorthand requires the source and binds the named target: %s', text => {
  expect(qqImageConfirmationReply(request(text), options)).toBe(QQ_IMAGE_SOURCE_REPLY);
  const edit = { ...request(text), imageInput: { urls: [], reply: 'source' } };
  expect(qqImageRequested(text, edit.imageInput)).toBe(true);
  expect(qqImageConfirmationReply(edit, options)).toBeUndefined();
  const plan = qqImageCommandPlan(edit, { mode: 'edit', instruction: '按用户要求替换角色', characters: [] }, options, 1);
  const target = text.includes('栞栞') ? options.characters![1] : options.characters![0];
  expect(plan.references).toEqual([target.referenceImage]);
  expect(plan.prompt).toContain(`参考图2只用于锁定${target.name}`);
  expect(plan.prompt).toContain(text);
  expect(plan.prompt).toContain('默认保留原图的画风');
  expect(plan.prompt).toContain('以用户明确要求为准');
  expect(plan.prompt).not.toContain('不得用新角色替换原图人物');
  expect(plan.prompt).not.toContain('补充参考图仅用于用户要求新增的角色');
});

test('将 multi-page replacement is recognized and preserves both explicitly mapped targets', () => {
  const edit = { ...request('将这组图里前五张换成岁己、最后一张换成栞栞'), imageInput: { urls: [], reply: 'source' } };
  expect(qqImageRequested(edit.text, edit.imageInput)).toBe(true);
  expect(qqImageCommandForRequest(edit, { mode: 'create', instruction: edit.text, characters: [] }).mode).toBe('edit');
  const plan = qqImageCommandPlan(edit, { mode: 'edit', instruction: edit.text, characters: [] }, options, 6);
  expect(plan.references).toEqual(options.characters!.map(item => item.referenceImage));
  expect(plan.prompt).toContain(edit.text);
});

test('adding a person to a quoted image is an edit rather than a new drawing', () => {
  const text = '加入一个饼干人作为老公';
  const attached = { ...request(text), imageInput: { urls: [], reply: 'source' } };
  expect(qqImageRequested(text, attached.imageInput)).toBe(true);
  expect(qqImageConfirmationReply(attached, options)).toBeUndefined();
  expect(qqImageCommandForRequest(attached, { mode: 'create', instruction: text, characters: [] }))
    .toEqual({ mode: 'edit', instruction: text, characters: [] });
  expect(qqImageCommandReply(attached, { mode: 'edit', instruction: text, characters: [] }, options)).toBeUndefined();
  expect(qqImageCommandPlan(attached, { mode: 'edit', instruction: text, characters: [] }, options, 1).prompt)
    .toContain('人物、物件必须加入并自然融入原图');
});

test.each(['把左肩上的饼干扣出来，做一个正视图', '提取帽子上的小装饰，单独画一张立绘'])
('local extraction requests with an attached image are treated as new reference-based drawings: %s', text => {
  expect(qqImageReferenceCreationRequested(text)).toBe(true);
  const attached = { ...request(text), imageInput: { urls: ['https://multimedia.nt.qq.com.cn/image'], reply: 'source' } };
  expect(qqImageCommandReply(attached, { mode: 'create', instruction: text, characters: [] }, options)).toBeUndefined();
});

test('an attached image can be used as a reference for a newly composed scene', () => {
  const text = '这是一个很安全的插画，参考这个画一个岁己和栞栞的，近的是岁己';
  const original = { ...request(text), imageInput: { urls: ['https://multimedia.nt.qq.com.cn/reference'], reply: undefined } };
  expect(qqImageConfirmationReply(original, options)).toBeUndefined();
  expect(qqImageCommandReply(original, { mode: 'create', instruction: text, characters: [] }, options)).toBeUndefined();
  const plan = qqImageCommandPlan(original, { mode: 'create', instruction: text, characters: [] }, options, 1);
  expect(plan.prompt).toContain('附图只用于参考构图、镜头、色彩或氛围');
  expect(plan.prompt).not.toContain('编辑给定原图');
  expect(plan.references).toEqual(options.characters!.map(character => character.referenceImage));
});

test.each(['变岁己是什么意思', '变岁己吗？', '不要变岁己', '“变岁己”是什么意思',
  '不要变 岁己 保持原图服饰不变', '变 岁己 保持原图服饰不变吗？'])
('questions and chatter about replacement do not authorize a legacy image request: %s', text => {
  expect(qqImageConfirmationReply({ ...request(text), imageInput: { urls: [], reply: 'source' } }, options)).toBeDefined();
});

test('replacement retains extra requirements and deduplicates selected target references', () => {
  const edit = { ...request('把左边的角色换成小岁，右边保持不变，改成水彩风格'), imageInput: { urls: [], reply: 'source' } };
  const plan = qqImageCommandPlan(edit, { mode: 'edit', instruction: edit.text, characters: ['岁己'] }, options, 1);
  expect(plan.references).toEqual([options.characters![0].referenceImage]);
  expect(plan.prompt).toContain(`<用户创作要求>${edit.text}</用户创作要求>`);
  expect(plan.prompt).toContain('其余人物保持原样');
  expect(plan.prompt).toContain('不照搬参考图的画风');
});
test('catalogue includes registry aliases and named references outside the registry', () => {
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ ai: { streamerRegistry: {
    seki: { displayName: '星汐Seki', aliases: ['七宝'], referenceImages: ['public/reference_images/seki.png'], characterDescription: '绿色头发' }
  }, roomSettings: {
    '123': { anchorName: '礼墨Sumi', characterDescription: '礼墨Sumi（东方龙少女）', referenceImage: 'public/reference_images/sumi_standing.png' },
    '456': { anchorName: '星汐', characterDescription: '星汐Seki（绿色头发）', referenceImage: 'public/reference_images/seki.png' }
  } } }));
  fs.writeFileSync(path.join(root, 'public/reference_images/seki.png'), 'reference');
  fs.writeFileSync(path.join(root, 'public/reference_images/七海手办.png'), 'reference');
  fs.writeFileSync(path.join(root, 'public/reference_images/sumi_standing.png'), 'reference');
  const characters = qqImageCharacters(root, { ...options, registryConfigPath: 'registry.json', characters: undefined });
  expect(qqImagePlan(confirmedRequest('生成七宝和七海一起跳舞的图片'), { ...options, characters }).references).toHaveLength(2);
  expect(qqImagePlan(confirmedRequest('生成星汐和礼墨一起跳舞的图片'), { ...options, characters }).references).toEqual([
    'public/reference_images/seki.png', 'public/reference_images/sumi_standing.png'
  ]);
});

test.each(['default', 'production'])('%s catalogue distinguishes Sumi from Sumire without filename entries', layer => {
  const characters = qqImageCharacters(path.resolve(__dirname, '../../..'), {
    ...options, registryConfigPath: `config/${layer}.json`, characters: undefined
  });
  for (const alias of ['礼墨', 'Sumi']) {
    expect(qqResolveImageCharacter(alias, characters)).toMatchObject({
      name: '礼墨Sumi', referenceImage: 'public/reference_images/sumi_standing_transparent.png'
    });
  }
  for (const alias of ['枝堇', 'Sumire']) {
    expect(qqResolveImageCharacter(alias, characters)).toMatchObject({
      name: '枝堇Sumire', referenceImage: 'public/reference_images/sumire_vr_official_standing.png'
    });
  }
  expect(characters.some(item => item.name.startsWith('sumi_standing'))).toBe(false);
});

test.each(['default', 'production'])('%s catalogue resolves four VirtuaReal newcomers together', layer => {
  const characters = qqImageCharacters(path.resolve(__dirname, '../../..'), {
    ...options, registryConfigPath: `config/${layer}.json`, characters: undefined
  });
  const members = [
    ['白石真', 'Makoto', 'jpg'], ['凛凛奈', 'Nana', 'png'],
    ['灯久', 'Tokyu', 'jpg'], ['池野原', 'Hara', 'jpg']
  ];
  const references = members.map(([name, english, ext]) => {
    const referenceImage = `public/reference_images/${english.toLowerCase()}_vr_official_standing.${ext}`;
    for (const alias of [name, english, name + english]) {
      expect(qqResolveImageCharacter(alias, characters)).toMatchObject({ name: name + english, referenceImage });
    }
    return referenceImage;
  });
  const plan = qqImagePlan(confirmedRequest('画一张白石真、凛凛奈、灯久和池野原的合照'), { ...options, characters });
  expect(new Set(plan.references)).toEqual(new Set(references));
  if (layer === 'production') {
    expect(qqImagePlan(confirmedRequest('画一张七海Nana7mi的图'), { ...options, characters }).references)
      .toEqual(['public/reference_images/七海手办.png']);
  }
});

test('maintained catalogue resolves both 七海 and 阿梓 in an interaction request', () => {
  const production = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../config/production.json'), 'utf8'));
  const registry = production.ai.streamerRegistry;
  const rooms = production.ai.roomSettings;
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ ai: {
    streamerRegistry: { azusa: registry.azusa }, roomSettings: { '80397': rooms['80397'], '21452505': rooms['21452505'] }
  } }));
  for (const reference of ['azusa_standing.png', '七海手办.png']) fs.writeFileSync(path.join(root, 'public/reference_images', reference), 'reference');
  const config = { ...options, registryConfigPath: 'registry.json', characters: undefined };
  const characters = qqImageCharacters(root, config);
  const text = '生成一张七海使用魔贯光杀炮攻击阿梓的图';
  const plan = qqImagePlan(confirmedRequest(text), { ...config, characters });
  expect(new Set(plan.references)).toEqual(new Set(['public/reference_images/七海手办.png', 'public/reference_images/azusa_standing.png']));
  expect(qqImageConfirmationReply(request(text), { ...config, characters })).toBeUndefined();
  expect(plan.prompt).toContain(text);
  expect(plan.prompt).toContain(rooms['80397'].characterDescription);
  expect(plan.prompt).toContain(rooms['21452505'].characterDescription);
});

test.each([2, 3, 8])('uploads all %i distinct character references with matching prompt identities in one request', async count => {
  const names = ['七海', '阿梓', '岁己', '栞栞', '三理', '星汐', '弥月', '犬绒'].slice(0, count);
  const characters = names.map((name, index) => ({ name, aliases: [name], description: `${name}的独立角色外观`, referenceImage: `public/reference_images/role-${index}.png` }));
  const references: Buffer[] = [];
  for (const [index, character] of characters.entries()) {
    const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 25 * index, g: 80, b: 160, alpha: 1 } } }).png().toBuffer();
    fs.writeFileSync(path.join(root, character.referenceImage), png); references.push(png);
  }
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: references[0].toString('base64') }] }), { status: 200 }));
  const text = count === 2 ? '生成一张七海使用魔贯光杀炮攻击阿梓的图' : `生成${names.join('、')}同框聚会的图片`;
  const result = await createQQImageGenerator(root, '900000001', { ...options, characters },
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any)(confirmedRequest(text), new AbortController().signal);
  expect(transport).toHaveBeenCalledTimes(1);
  const [endpoint, init] = transport.mock.calls[0] as unknown as [string, any];
  expect(endpoint).toContain('/images/edits');
  const parts = init.body.getBuffer().toString('latin1').split(`--${init.body.getBoundary()}`).filter((part: string) => part.includes('name="image[]"'));
  expect(parts).toHaveLength(count);
  for (const [index, character] of characters.entries()) {
    expect(parts[index]).toContain(references[index].toString('latin1'));
    expect(parts[index]).toContain(`filename="character-${index + 1}.png"`);
    expect(result.prompt).toContain(`参考图${index + 1}只用于锁定${character.name}的角色身份`);
  }
  expect(result.prompt).toContain('不要把多张参考图融合成同一个角色');
  expect(result.prompt).toContain(text);
});
test('sends real multipart reference bytes to dedicated provider once and archives viewable PNG', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#aaccee' } }).png().toBuffer();
  fs.writeFileSync(path.join(root, 'public/reference_images/sui.png'), png);
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { status: 200 }));
  const message = confirmedRequest('生成岁己在月球上看星星的图片');
  const result = await createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any)(message, new AbortController().signal);
  const [endpoint, init] = transport.mock.calls[0] as unknown as [string, any];
  expect(endpoint).toBe('http://127.0.0.1:8080/v1/images/edits');
  expect(init.headers.Authorization).toBe('Bearer fake-qq-key'); expect(init.body.getBuffer().toString()).toContain('name="image[]"');
  expect(init.body.getBuffer().toString()).toContain('name="size"\r\n\r\nauto');
  expect(init.body.getBuffer().toString()).toContain('Content-Type: image/png'); expect(transport).toHaveBeenCalledTimes(1);
  expect(qqDigest(fs.readFileSync(result.file))).toBe(result.sha256);
  await new QQRecords(root, '900000001').write(message, { status: 'sent', model: result.model, image: { sha256: result.sha256, prompt: result.prompt } });
  expect(new AdminQQRecords(root).image('900000001', '2026-10-28', message.key)).toEqual(fs.readFileSync(result.file));
  fs.writeFileSync(result.file, 'tampered'); expect(() => new AdminQQRecords(root).image('900000001', '2026-10-28', message.key)).toThrow();
});

test('six-page comic uses portrait output and uploads every original before both character references', async () => {
  const sources = await Promise.all(Array.from({ length: 6 }, (_, index) => sharp({ create: {
    width: 8, height: 12, channels: 3, background: { r: index * 35, g: 80, b: 160 } } }).png().toBuffer()));
  for (const character of options.characters!) fs.writeFileSync(path.join(root, character.referenceImage), sources[0]);
  const message = { ...request('把这批图一起变成一个长漫，白发校服角色全部变岁己，黄发角色变栞栞'),
    imageInput: { urls: sources.map((_, index) => `https://gchat.qpic.cn/source-${index}`) } };
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: sources[0].toString('base64') }] })));
  const result = await createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any)
    (message, new AbortController().signal, { mode: 'edit', instruction: message.text, characters: [] }, sources);
  const [endpoint, init] = transport.mock.calls[0] as unknown as [string, any];
  expect(endpoint).toContain('/images/edits');
  const body = init.body.getBuffer().toString('latin1');
  expect(body).toContain('name="size"\r\n\r\n1024x1536');
  const parts = body.split(`--${init.body.getBoundary()}`).filter((part: string) => part.includes('name="image[]"'));
  expect(parts).toHaveLength(8);
  for (const [index, source] of sources.entries()) {
    expect(parts[index]).toContain(`filename="source-${index + 1}.png"`);
    expect(parts[index]).toContain(source.toString('latin1'));
  }
  expect(parts[6]).toContain('filename="character-1.png"');
  expect(parts[7]).toContain('filename="character-2.png"');
  expect(result.prompt).toContain('前6张原图按输入顺序从上到下');
  expect(result.prompt).toContain('参考图7只用于锁定岁己');
  expect(result.prompt).toContain('参考图8只用于锁定栞栞');
  expect(result.prompt).toContain(message.text);
  expect(transport).toHaveBeenCalledTimes(1);
});
test('crowded multi-image edits request a portrait canvas and complete contact-sheet layout', async () => {
  const sources = await Promise.all(Array.from({ length: 9 }, (_, index) => sharp({ create: {
    width: 8, height: 12, channels: 3, background: { r: index * 20, g: 80, b: 160 } } }).png().toBuffer()));
  fs.writeFileSync(path.join(root, 'public/reference_images/sui.png'), sources[0]);
  const message = { ...request('变岁己'), imageInput: { urls: sources.map((_, index) => `https://gchat.qpic.cn/source-${index}`) } };
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: sources[0].toString('base64') }] })));
  const result = await createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any)
    (message, new AbortController().signal, { mode: 'edit', instruction: message.text, characters: [] }, sources);
  const body = (transport.mock.calls[0] as unknown as [string, any])[1].body.getBuffer().toString('latin1');
  expect(body).toContain('name="size"\r\n\r\n1024x1536');
  expect(result.prompt).toContain('完整容纳全部原图对应的结果');
  expect(result.prompt).toContain('禁止裁掉最后一行');
});
test.each([
  ['宽高比９：１６', '864x1536'], ['16:9 横屏', '1536x864'], ['1920×1080', '1536x864'],
  ['正方形', '1024x1024'], ['不要横图，改成竖图', '1024x1536'], ['时钟显示12:30', undefined],
  ['画一片森林', undefined], ['画幅比例为1:5', '512x1536']
] as const)('canvas request %s', (text, size) => expect(qqRequestedCanvas(text)).toBe(size));

test('landscape, square and extreme originals use bounded canvas sizes', () => {
  expect(qqCanvasSize(1400, 1048)).toBe('1536x1152');
  expect(qqCanvasSize(800, 800)).toBe('1024x1024');
  expect(qqCanvasSize(100, 900)).toBe('512x1536');
});

test.each([
  ['edit', '变岁己', 1, '1152x1536'], ['edit', '变岁己，画幅16:9', 1, '1536x864'],
  ['create', '参考构图重新创作一张岁己的图片', 1, 'auto'],
  ['create', '参考构图融合成一张岁己的图片', 2, 'auto']
] as const)('frames %s %s using only the original when editing', async (mode, text, count, size) => {
  const source = await sharp({ create: { width: 1048, height: 1400, channels: 3, background: 'white' } }).png().toBuffer();
  fs.writeFileSync(path.join(root, options.characters![0].referenceImage), await sharp(source).resize(64, 32).png().toBuffer());
  const message = { ...request(text), mediaIntent: mode === 'create' ? 'image_create' as const : 'image_edit' as const,
    imageInput: { urls: Array.from({ length: count }, (_, i) => 'https://gchat.qpic.cn/' + i) } };
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: source.toString('base64') }] })));
  const result = await createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any)
    (message, new AbortController().signal, { mode, instruction: text, characters: ['岁己'] }, Array(count).fill(source));
  const form = (transport.mock.calls[0] as unknown as [string, any])[1].body.getBuffer();
  expect(form.includes('name="size"\r\n\r\n' + size)).toBe(true);
  expect(form.includes(source)).toBe(true);
  expect(result.prompt.includes('保留原图完整取景范围')).toBe(mode === 'edit');
});

test('generic requests use generations and never download provider-supplied URLs or retry', async () => {
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ url: 'http://127.0.0.1/private' }] }), { status: 200 }));
  const generate = createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any);
  await expect(generate(confirmedRequest('生成星空的图片'), new AbortController().signal)).rejects.toMatchObject({ diagnostic: { stage: 'image_decode', code: 'image_bytes', httpStatus: 200 } });
  expect(transport).toHaveBeenCalledTimes(1); expect((transport.mock.calls[0] as unknown as [string])[0]).toContain('/images/generations');
  expect(JSON.parse((transport.mock.calls[0] as unknown as [string, any])[1].body).size).toBe('auto');
});

test('GIF requests route to 2.6, ask for GIF output, and reject a static GIF response', async () => {
  const staticGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const transport = jest.fn(async (_url: string, init: any) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    expect(body).toMatchObject({ model: 'gpt-image-2.6-sunburst', output_format: 'gif' });
    return new Response(JSON.stringify({ data: [{ b64_json: staticGif.toString('base64') }] }), { status: 200 });
  });
  const generate = createQQImageGenerator(root, '900000001', { ...options, gifModel: 'gpt-image-2.6-sunburst' },
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any);
  await expect(generate(request('生成一张会动的GIF图：星空闪烁'), new AbortController().signal))
    .rejects.toMatchObject({ diagnostic: { stage: 'image_decode', code: 'image_animation' } });
  expect(transport).toHaveBeenCalledTimes(1);
});
test('image HTTP failures retain status and upstream ID while omitting the provider error body', async () => {
  const transport = jest.fn(async () => new Response('private provider diagnostics fake-qq-key', { status: 503, headers: { 'x-request-id': 'image-req-123' } }));
  const generate = createQQImageGenerator(root, '900000001', options, { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any);
  let error: any;
  try { await generate(confirmedRequest('生成星空图片'), new AbortController().signal); } catch (caught) { error = caught; }
  expect(error.diagnostic).toMatchObject({ stage: 'image_http', code: 'http_error', httpStatus: 503, requestId: 'image-req-123' });
  expect(JSON.stringify(error.diagnostic)).not.toMatch(/private|fake-qq-key/u); expect(transport).toHaveBeenCalledTimes(1);
});

test.each(['Upstream request failed', 'Our servers are currently overloaded. Please try again later.'])('records an allow-listed upstream message without leaking arbitrary body text: %s', async message => {
  const transport = jest.fn(async () => new Response(JSON.stringify({ error: { message, secret: 'do-not-store' } }),
    { status: 502, headers: { 'x-request-id': 'image-upstream-502' } }));
  const generate = createQQImageGenerator(root, '900000001', options,
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any);
  let error: any;
  try { await generate(confirmedRequest('生成星空图片'), new AbortController().signal); } catch (caught) { error = caught; }
  expect(error.diagnostic).toMatchObject({ code: 'http_error', httpStatus: 502, requestId: 'image-upstream-502', upstreamMessage: message });
  expect(JSON.stringify(error.diagnostic)).not.toContain('do-not-store');
  expect(transport).toHaveBeenCalledTimes(1);
});

test.each([
  ['moderation_blocked', 'image_moderation'],
  ['invalid_image', 'http_error'],
  ['private-fake-qq-key', 'http_error'],
])('image HTTP error code %s is classified without leaking the provider body', async (code, expected) => {
  const transport = jest.fn(async () => new Response(JSON.stringify({ error: {
    code, message: 'private provider detail fake-qq-key moderation_blocked', param: 'private image URL'
  } }), { status: 400, headers: { 'x-request-id': 'image-rejected-123' } }));
  const generate = createQQImageGenerator(root, '900000001', options,
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any);
  let error: any;
  try { await generate(confirmedRequest('生成星空图片'), new AbortController().signal); } catch (caught) { error = caught; }
  expect(error.diagnostic).toMatchObject({ stage: 'image_http', code: expected, httpStatus: 400, requestId: 'image-rejected-123' });
  expect(JSON.stringify(error.diagnostic)).not.toMatch(/private|fake-qq-key|moderation_blocked/u);
  expect(transport).toHaveBeenCalledTimes(1);
});

test.each([false, true])('streamed HTTP errors are bounded before classification (oversized=%s)', async oversized => {
  const body = JSON.stringify({ error: { code: 'moderation_blocked', message: 'rejected safety_violations=[sexual].' } });
  let chunksRead = 0;
  const stream = Readable.from((async function* () {
    for (const chunk of oversized ? [' '.repeat(16385), body] : [body.slice(0, 40), body.slice(40)]) {
      chunksRead++; yield Buffer.from(chunk);
    }
  })());
  const transport = jest.fn(async () => new Response(stream, { status: 400 }));
  const generate = createQQImageGenerator(root, '900000001', options,
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any);
  await expect(generate(confirmedRequest('生成星空图片'), new AbortController().signal))
    .rejects.toMatchObject({ diagnostic: { code: oversized ? 'http_error' : 'image_sexual', httpStatus: 400 } });
  expect(chunksRead).toBeLessThanOrEqual(2); expect(transport).toHaveBeenCalledTimes(1);
});

test.each(['not JSON moderation_blocked', JSON.stringify({ error: { code: 'moderation_blocked', message: 'x'.repeat(20000) } })])
('malformed or oversized provider errors remain generic', async body => {
  const transport = jest.fn(async () => new Response(body, { status: 400 }));
  const generate = createQQImageGenerator(root, '900000001', options,
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any);
  await expect(generate(confirmedRequest('生成星空图片'), new AbortController().signal))
    .rejects.toMatchObject({ diagnostic: { stage: 'image_http', code: 'http_error', httpStatus: 400 } });
  expect(transport).toHaveBeenCalledTimes(1);
});

test.each([
  ['moderation_blocked', 'rejected safety_violations=[sexual].', 'image_sexual'],
  ['moderation_blocked', 'rejected safety_violations=[violence].', 'image_moderation'],
  ['moderation_blocked', 'sexual appears in arbitrary text', 'image_moderation'],
  [undefined, 'GIF output is not enabled for this request.', 'image_gif_unavailable'],
  ['invalid_image', 'rejected safety_violations=[sexual].', 'http_error'],
])('sexual-content replies require both the rejection code and the structured category', async (code, message, expected) => {
  const transport = jest.fn(async () => new Response(code === undefined ? JSON.stringify({ detail: message }) : JSON.stringify({ error: { code, message } }), { status: 400 }));
  const generate = createQQImageGenerator(root, '900000001', options,
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake-qq-key' }, transport as any);
  await expect(generate(confirmedRequest('生成星空图片'), new AbortController().signal))
    .rejects.toMatchObject({ diagnostic: { stage: 'image_http', code: expected, httpStatus: 400 } });
  expect(transport).toHaveBeenCalledTimes(1);
});

const standing = { name: '岁己SUI', aliases: ['岁己', '小岁'], description: '白衬衫、灰色菱格针织背心、粉色书包和黑色乐福鞋',
  referenceImage: 'public/reference_images/sui_jk_official_standing.png' };
test.each([
  ['变岁己', true], ['变小岁,保持原图风格和服饰', true],
  ['把这张图变成绝区零风格的岁己,衣服袜子鞋子不变', true],
  ['参考这张图变成绝区零风格的岁己,保持参考图衣服袖子袜子鞋子', true],
  ['变岁己，按角色服装', false], ['变岁己，服装用岁己的衣服', false],
  ['变岁己，按参考图服装', true], ['变岁己，不要用角色服装', true], ['变岁己，换上红色礼服', true], ['变岁己，换上默认服装', false], ['加入一个岁己', false]
] as const)('uploads the full illustration and selects outfit details for: %s', async (text, keep) => {
  const source = await sharp({ create: { width: 32, height: 64, channels: 3, background: 'blue' } }).png().toBuffer();
  const full = await sharp({ create: { width: 96, height: 256, channels: 3, background: 'red' } }).png().toBuffer();
  const file = path.join(root, standing.referenceImage);
  fs.writeFileSync(file, full);
  const transport = jest.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: source.toString('base64') }] })));
  const original = { ...request(text), mediaIntent: 'image_edit' as const, imageInput: { urls: [], reply: 'source' } };
  const render = createQQImageGenerator(root, '900000001', { ...options, characters: [standing] },
    { url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'fake' }, transport as any);
  const result = await render(original, new AbortController().signal, { mode: 'edit', instruction: text, characters: ['岁己'] }, [source]);
  const body = (transport.mock.calls[0] as unknown as [string, any])[1].body.getBuffer();
  expect(body.includes(source)).toBe(true);
  expect(body.includes(full)).toBe(true);
  expect(result.prompt.includes('灰色菱格针织背心')).toBe(!keep);
  expect(result.prompt).toContain('要求穿角色服装时，服装以对应的完整角色立绘为准');
  expect(fs.readFileSync(file)).toEqual(full);
});

test('recoloring preserves original cuts and explicit skins respect clothing overrides', () => {
  const skin = { ...standing, name: '岁己·小红帽', aliases: ['小红帽'], skin: '小红帽', baseCharacter: standing.name,
    referenceImage: 'public/reference_images/岁己小红帽立绘.png' };
  const shiori = { ...options.characters![1], referenceImage: 'public/reference_images/栞栞制服加獭獭栞.png' };
  const config = { ...options, characters: [standing, shiori, skin] };
  const plan = (text: string, mode: 'edit' | 'create' = 'edit') => qqImageCommandPlan({
    ...request(text), mediaIntent: mode === 'edit' ? 'image_edit' : 'image_create', imageInput: { urls: [], reply: 'source' }
  }, { mode, instruction: text, characters: [] }, config, 1);
  const duo = plan('变岁己和栞栞,保持参考图服装,服装可以变岁己和栞栞的合适的配色');
  expect(duo.references).toEqual([standing.referenceImage, shiori.referenceImage]);
  expect(duo.prompt).toContain('只改配色时保留原衣款式');
  expect(duo.prompt).not.toContain('粉色书包');
  expect(plan('变小红帽').prompt).toContain('粉色书包');
  expect(plan('变小红帽，服装不变').prompt).not.toContain('粉色书包');
  expect(plan('变小红帽，服装不变').references).toEqual([skin.referenceImage]);
  expect(plan('参考这张图重新画一张岁己', 'create').prompt).toContain('粉色书包');
});

test.each([
  ['岁己穿角色服装，栞栞保留原图服装', true],
  ['岁己按参考图服装，栞栞用角色服装', false]
] as const)('separates outfit instructions for each named person: %s', (text, useSuiOutfit) => {
  const shiori = { ...options.characters![1], description: '棕色水手服' };
  const plan = qqImageCommandPlan({ ...request(text), mediaIntent: 'image_edit', imageInput: { urls: [], reply: 'source' } },
    { mode: 'edit', instruction: text, characters: [] }, { ...options, characters: [standing, shiori] }, 1);
  expect(plan.references).toEqual([standing.referenceImage, shiori.referenceImage]);
  expect(plan.prompt.includes('粉色书包')).toBe(useSuiOutfit);
  expect(plan.prompt.includes('棕色水手服')).toBe(!useSuiOutfit);
});
