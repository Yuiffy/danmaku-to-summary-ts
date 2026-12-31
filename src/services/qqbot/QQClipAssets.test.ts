import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { qqClipAssets } from './QQClipAssets';
import { qqDigest, QQRequest } from './QQPolicy';
import { sendQQReply } from '../../tools/qqbot/run';

test('authenticated asset commands retrieve only approved catalog bytes and use the passive reply window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-clip-'));
  const dir = path.join(root, 'data/runtime/clip-creative-assets');
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffaa66' } }).png().toBuffer();
  const request: QQRequest = { scope: 'group', key: 'k', user: 'u', msgId: 'm', targetId: 'g', createdAt: 1, text: '' };
  const cut = jest.fn(async () => bytes);
  const lookup = (text: string) => qqClipAssets(root, { ...request, text }, new AbortController().signal, cut);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(root, 'config'));
    const sound = { id: 'laugh', label: '轻笑', tags: ['罐头笑声'], file: 'laugh.mp3', sha256: qqDigest(bytes),
      kind: 'sound', license: 'CC0 1.0', sampleStart: 2, sampleSeconds: 1.5 };
    fs.writeFileSync(path.join(root, 'config/clip-creative-assets.json'), JSON.stringify({ assets: [sound,
      { ...sound, id: 'restricted', license: 'restricted' }] }));
    fs.writeFileSync(path.join(dir, sound.file), bytes);
    const official = { id: 'sui_up_01', kind: 'official', label: '笑了', tags: ['岁己','表情包'], file: 'sui_up_01.png', sha256: qqDigest(bytes) };
    fs.writeFileSync(path.join(dir, official.file), bytes);
    fs.writeFileSync(path.join(dir, 'sui-official.json'), JSON.stringify([official,
      { ...official, id: 'sui_room_02', file: 'chick.png' },
      { ...official, id: 'sui_collection_03', file: 'sui_collection_03.png', qqShare: false }]));
    fs.writeFileSync(path.join(dir, 'chick.png'), bytes);
    fs.writeFileSync(path.join(dir, 'qq-candidates.json'), JSON.stringify([{ ...sound, id: 'private', kind: 'candidate', qqShare: true }]));
    fs.writeFileSync(path.join(dir, 'library.local.json'), JSON.stringify([{ ...sound, id: 'imagegen_1234567890123456', kind: 'sticker', file: 'chick.png', qqShare: true, tags: ['搞笑贴图'] }]));
    expect(await lookup('素材不错')).toBeUndefined();
    expect(await qqClipAssets(root, { ...request, scope: 'c2c', text: '罐头笑声' }, new AbortController().signal, cut)).toBeUndefined();
    expect((await lookup('取素材 private'))?.image).toBeUndefined();
    expect((await lookup('取素材 第2页'))?.image).toBeUndefined();
    expect(await lookup('帮我画搞笑贴图')).toBeUndefined();
    expect((await lookup('搜素材 罐头笑声'))?.text).toContain('共1项');
    const list = await lookup('搜素材 岁己表情包');
    expect(list?.text).toContain('共1项');
    expect(list?.text).toContain('笑了 · sui_up_01');
    expect(list?.image?.file).toBe('preview.png');
    expect((await lookup('搜素材 罐头笑声'))?.image).toBeUndefined();
    const laugh = { ...official, id: 'sui_collection_02', file: 'sui_collection_02.png', label: '哈哈',
      tags: ['岁己','收藏集','捂脸','小表情','笑哭','搞了个大笑','表情包'] };
    fs.writeFileSync(path.join(dir, laugh.file), bytes);
    fs.writeFileSync(path.join(dir, 'sui-official.json'), JSON.stringify([official, laugh]));
    for (const word of ['笑哭', '搞了个大笑', '岁己的收藏集的捂脸小表情']) {
      expect((await lookup('搜素材 ' + word))?.text).toContain('哈哈 · sui_collection_02');
    }
    const mosaic = (await lookup('搜素材 岁己'))?.image?.clipAsset;
    expect((await sharp(mosaic!.buffer).metadata()).width).toBe(744);
    fs.writeFileSync(path.join(dir, laugh.file), 'changed');
    expect((await lookup('搜素材 岁己'))?.image).toBeUndefined();
    expect((await lookup('岁己表情包'))?.text).toContain('直播间官方表情');
    expect((await lookup('取素材 岁己 笑了'))?.image?.file).toBe(official.file);
    expect((await lookup('取素材 ../../secret'))?.image).toBeUndefined();
    expect(cut).not.toHaveBeenCalled();
    const bot = { uploadMedia: jest.fn(async () => ({ file_info: 'info' })), send: jest.fn(async () => ({ id: 'ok' })) };
    for (const [text, fileType] of [['罐头笑声', 4], ['搞笑贴图', 1], ['取素材 sui_up_01', 1]] as const) {
      const delivery = (await lookup(text))!;
      await sendQQReply(bot as any, request, delivery.text, delivery.image);
      expect(bot.uploadMedia).toHaveBeenLastCalledWith(expect.objectContaining({ fileType, buffer: bytes, srvSendMsg: false }));
      expect(bot.send).toHaveBeenLastCalledWith(expect.objectContaining({ target: { scope: 'group', targetId: 'g', msgId: 'm' } }));
    }
    expect(cut).toHaveBeenCalledWith(path.join(dir, sound.file), 2, 1.5, expect.anything());
    bot.uploadMedia.mockRejectedValueOnce(new Error('upload unavailable'));
    const failed = (await lookup('搞笑贴图'))!;
    await sendQQReply(bot as any, request, failed.text, failed.image);
    expect(bot.send).toHaveBeenLastCalledWith(expect.objectContaining({ msgType: 0, content: expect.stringContaining('上传失败') }));
    fs.writeFileSync(path.join(dir, 'feedback.jsonl'), JSON.stringify({ key: 'laugh:' + sound.sha256 + ':2:1.5', action: 'disable' }));
    expect((await lookup('罐头笑声'))?.image).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'chick.png'), 'changed');
    expect((await lookup('搞笑贴图'))?.image).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
