import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { Response } from 'node-fetch';
import { qqFrameDeliveryRequested, qqRequest, qqVideoConversation } from './QQPolicy';
import { qqVideoInput } from './QQVideoInputPolicy';
import { QQVideoInputs } from './QQVideoInputs';
import { createQQImageTools } from './QQImageTools';
import { QQImageInputs } from './QQImageInputs';
import sharp from 'sharp';

const url='https://multimedia.nt.qq.com.cn/download?private-token';
const req=()=>qqRequest({kind:'group',rawEventType:'GROUP_AT_MESSAGE_CREATE',senderId:'member',groupOpenid:'group',
  messageId:'video',timestamp:new Date().toISOString(),content:'直接生成视频变岁己',attachments:[{content_type:'video/mp4',url}]},Date.now())!;
const signal=()=>new AbortController().signal;
let root:string;
beforeEach(async()=>{root=await fs.mkdtemp(path.join(os.tmpdir(),'qq-video-input-'));});
afterEach(async()=>{await fs.rm(root,{recursive:true,force:true});});

test('video quote selection respects explicit quote identity, MIME, URL allowlist and attachment limits',()=>{
  const video={content_type:'video/mp4',url};
  const gif={content_type:'image/gif',url};
  expect(qqVideoInput({msgType:103,refMsgIdx:'v',msgElements:[{msg_idx:'v',attachments:[video]}]})).toEqual({urls:[url]});
  expect(qqVideoInput({attachments:[gif]})).toEqual({urls:[url]});
  expect(qqVideoInput({refMsgIdx:'image',msgElements:[{msg_idx:'other',attachments:[video]},
    {msg_idx:'image',attachments:[{content_type:'image/png',url}]}]})).toBeUndefined();
  expect(qqVideoInput({refMsgIdx:'missing',msgElements:[{msg_idx:'other',attachments:[video]}]})).toBeUndefined();
  expect(qqVideoInput({attachments:[{content_type:'video/mp4',url:'https://evil.invalid/video'}]})).toEqual({urls:[],invalid:true});
  expect(qqVideoInput({attachments:Array(4).fill(video)})).toMatchObject({invalid:true});
  expect(qqVideoInput({attachments:[{content_type:'text/plain',url}]})).toBeUndefined();
  expect(req().imageInput).toBeUndefined();
});
test('GIF attachments enter the video route instead of the image route', () => {
  const request = qqRequest({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'member', groupOpenid: 'group',
    messageId: 'gif', timestamp: new Date().toISOString(), content: '参考这个GIF生成岁己的视频',
    attachments: [{ content_type: 'image/gif', url }] }, Date.now())!;
  expect(request.videoInput).toEqual({ urls: [url] });
  expect(request.imageInput).toBeUndefined();
});
test('a current video cannot bind an unrelated recent group image as its source',async()=>{
  const load=jest.fn(), recent={read:jest.fn(),select:jest.fn()};
  const tools=createQQImageTools(req(),{characters:[]} as any,load,jest.fn(),undefined,undefined,recent);
  expect(tools.tools.map(tool=>tool.name)).not.toContain('read_recent_images');
  expect(tools.tools.map(tool=>tool.name)).not.toContain('select_recent_image');
  await tools.prepare!();expect(load).not.toHaveBeenCalled();expect(recent.read).not.toHaveBeenCalled();
});

const quotedFrame = (content: string) => {
  const now = Date.now();
  return qqRequest({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'member', groupOpenid: 'group',
    messageId: 'frame', timestamp: new Date(now).toISOString(), content, msgType: 103, refMsgIdx: 'quote',
    msgElements: [{ msg_idx: 'quote', content: '取最后一帧', attachments: [{ content_type: 'video/mp4', url }] }] }, now)!;
};

test('binds only the current frame selection and routes raw frames and image edits independently', () => {
  expect(quotedFrame('谢谢').videoFrame).toBeUndefined();
  expect(quotedFrame('如何提取第一帧').videoFrame).toBeUndefined();
  expect(quotedFrame('不要提取第一帧').videoFrame).toBeUndefined();
  expect(quotedFrame('请取第一帧和第二帧').videoFrame).toEqual({ invalid: true });
  expect(quotedFrame('导出第120帧').videoFrame).toEqual({ frame: 120 });
  expect(quotedFrame('提取第一百二十帧').videoFrame).toEqual({ frame: 120 });
  expect(qqFrameDeliveryRequested(quotedFrame('提取视频第一帧发我'))).toBe(true);
  const edit = quotedFrame('把视频第一帧变变小岁');
  expect(edit).toMatchObject({ videoFrame: { frame: 1 }, imageInput: { urls: [], videoFrames: true }, videoInput: { urls: [url] } });
  expect(qqVideoConversation(edit)).toBe(false);
  expect(qqFrameDeliveryRequested(edit)).toBe(false);
  expect(qqFrameDeliveryRequested(quotedFrame('参考视频第一帧生成一张图片'))).toBe(false);
  expect(qqVideoConversation(quotedFrame('参考视频第一帧生成一张图片'))).toBe(false);
  expect(qqVideoConversation(quotedFrame('用原视频第一帧做参考图，再生成小岁散步的视频'))).toBe(true);
  const now = Date.now();
  const image = qqRequest({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'member', groupOpenid: 'group',
    messageId: 'image', timestamp: new Date(now).toISOString(), content: '生成小岁的散步视频，用这张图作首帧',
    attachments: [{ content_type: 'image/png', url }] }, now)!;
  expect(image.videoFrame).toBeUndefined();
  expect(image.imageInput?.urls).toEqual([url]);
});

test('downloads and probes a real MP4 without altering reference bytes',async()=>{
  const file=path.join(root,'fixture.mp4');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=size=256x256:rate=2:duration=2',
    '-an','-c:v','libx264','-pix_fmt','yuv420p',file],{windowsHide:true});
  const bytes=await fs.readFile(file), transport=jest.fn(async()=>new Response(bytes,{headers:{'content-type':'video/mp4'}}));
  const inputs=new QQVideoInputs(root,'900000001',transport as any);
  const source=await inputs.load(req(),signal());
  expect(source[0].durationMs).toBe(2000);expect(await fs.readFile(source[0].file)).toEqual(bytes);
  expect(transport.mock.calls).toHaveLength(1);
});

test('downloads GIF attachments as animated video references and converts them before probing', async () => {
  const gifFile = path.join(root, 'fixture.gif');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    'testsrc=size=256x256:rate=2', '-t', '2', '-vf', 'fps=2', '-loop', '0', gifFile], { windowsHide: true });
  const gif = await fs.readFile(gifFile);
  const transport = jest.fn(async () => new Response(gif, { headers: { 'content-type': 'image/gif' } }));
  const request = { ...req(), videoInput: { urls: [url] } };
  const inputs = new QQVideoInputs(root, '900000001', transport as any);
  const [source] = await inputs.load(request, signal());
  expect(source.durationMs).toBe(2000);
  expect(source.file).toMatch(/video-[a-f0-9]{64}\.mp4$/u);
  expect((await fs.readFile(source.file)).subarray(4, 8).toString('ascii')).toBe('ftyp');
});

test('trims a long reference and renders a reordered multi-cut MP4 with the original audio', async () => {
  const original = path.join(root, 'long.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=red:size=256x256:rate=30:duration=12',
    '-f', 'lavfi', '-i', 'color=blue:size=256x256:rate=30:duration=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=24',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a',
    '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', original], { windowsHide: true });
  const bytes = await fs.readFile(original);
  const transport = jest.fn(async () => new Response(bytes, { headers: { 'content-type': 'video/mp4' } }));
  const inputs = new QQVideoInputs(root, '900000001', transport as any);
  const frames = new QQImageInputs(root, '900000001', undefined, undefined, undefined,
    async (request, abort) => [(await inputs.frame(request, abort)).bytes]);
  const imageRequest = quotedFrame('把第一帧变变小岁');
  const execute = jest.fn(async () => ({ status: 'generated' as const, message: '完成' }));
  const imageTools = createQQImageTools(imageRequest, { characters: [] } as any,
    () => frames.load(imageRequest, signal()), execute);
  await expect(imageTools.tools.find(tool => tool.name === 'generate_image')!.execute({
    mode: 'create', instruction: '替换人物', characters: []
  })).resolves.toMatchObject({ status: 'generated' });
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ mode: 'edit' }));
  const rgb = async (png: Buffer) => sharp(png).resize(1, 1).removeAlpha().raw().toBuffer();
  expect((await rgb((await frames.load(imageRequest, signal()))[0]))[0]).toBeGreaterThan(200);
  const timestamp = await inputs.frame(quotedFrame('取00:18.500那一帧'), signal());
  expect(timestamp.label).toBe('18.5秒处的画面');
  expect((await rgb(timestamp.bytes))[2]).toBeGreaterThan(200);
  expect((await rgb((await inputs.frame(quotedFrame('获取最后一帧'), signal())).bytes))[2]).toBeGreaterThan(200);
  await expect(inputs.frame(quotedFrame('取00:24那一帧'), signal())).rejects.toThrow('取帧时间超出');
  await expect(inputs.frame(quotedFrame('取第999帧'), signal())).rejects.toThrow('未能提取第999帧');
  const [automatic] = await inputs.load(req(), signal());
  expect(automatic).toMatchObject({ durationMs: 15000, cut: '0–15秒' });
  const reference = { ...req(), text: '截取00:15到00:20作为参考，再生成岁己的视频' };
  const [manual] = await inputs.load(reference, signal());
  expect(manual).toMatchObject({ durationMs: 5000, cut: '15–20秒' });
  const edit = await inputs.edit({ ...req(), text: '保留00:18-00:20和00:02-00:05，拼起来发我' }, signal());
  expect(edit.video).toMatchObject({ durationMs: 5000, cut: '18–20秒、2–5秒' });
  const audio = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries',
    'stream=codec_name', '-of', 'csv=p=0', edit.video!.file], { windowsHide: true, encoding: 'utf8' });
  expect(audio.trim()).toBe('aac');
  const pixel = (position: string) => execFileSync('ffmpeg', ['-v', 'error', '-ss', position,
    '-i', edit.video!.file, '-frames:v', '1', '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { windowsHide: true });
  expect(pixel('0.5')[2]).toBeGreaterThan(200);
  expect(pixel('2.5')[0]).toBeGreaterThan(200);
}, 20000);

test('rejects redirect, size, MIME, invalid bytes, dimensions and total duration before queue admission',async()=>{
  const bytes=Buffer.from('0000ftypisom0000'), probe=jest.fn(async()=>({width:256,height:256,durationMs:8000}));
  for(const response of [new Response(bytes,{status:302}),new Response(bytes,{headers:{'content-type':'text/plain'}}),
    new Response('bad',{headers:{'content-type':'video/mp4'}}),new Response(bytes,{headers:{'content-type':'video/mp4','content-length':String(50*1024*1024+1)}})]) {
    const inputs=new QQVideoInputs(root,'900000001',jest.fn(async()=>response) as any,probe);
    await expect(inputs.load(req(),signal())).rejects.toThrow('未提交');
  }
  expect(probe).not.toHaveBeenCalled();
  const input=req();input.videoInput!.urls=[url,url];
  const inputs=new QQVideoInputs(root,'900000001',jest.fn(async()=>new Response(bytes,{headers:{'content-type':'video/mp4'}})) as any,probe);
  await expect(inputs.load(input,signal())).rejects.toThrow('总时长');
  probe.mockResolvedValue({width:100,height:256,durationMs:3000});
  await expect(inputs.load(req(),signal())).rejects.toThrow('200—2160');
  const abort=new AbortController();abort.abort(new Error('cancelled'));
  await expect(inputs.load(req(),abort.signal)).rejects.toThrow('cancelled');
});
