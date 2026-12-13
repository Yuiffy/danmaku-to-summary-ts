import { QQBilibiliInputs } from './QQBilibiliInputs';
import { qqRequest, qqVideoConversation } from './QQPolicy';
import { QQVideoInputs } from './QQVideoInputs';
import { QQImageInputs } from './QQImageInputs';
import { QQImageConfig, qqImageCommandReply } from './QQImagePolicy';

const url = 'https://www.bilibili.com/video/BV1wpsb67Epm/';
const now = Date.now();
const request = (content: string, quote?: string) => qqRequest({
  kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', senderId: 'member',
  groupOpenid: 'group', messageId: 'request', timestamp: new Date(now).toISOString(), content,
  ...(quote ? { refMsgIdx: 'selected', msgElements: [
    { msg_idx: 'other', content: 'https://b23.tv/Unrelated' }, { msg_idx: 'selected', content: quote }
  ] } : {})
}, now)!;

test('current Bilibili text binds as a video without sending the share URL into the draft', () => {
  const result = request(`参考 ${url}?p=2&share_token=private 做成岁己的视频`);
  expect(result.text).toBe('参考 做成岁己的视频');
  expect(result.videoInput?.bilibili?.url).toBe(url + '?p=2');
  expect(result.imageInput).toBeUndefined();
});

test('the selected Bilibili quote authorizes generation with frames as the image source', async () => {
  const result = request('参考这个视频画一张岁己海报', url + '?share_token=private');
  expect(qqVideoConversation(result)).toBe(false);
  expect(result.bilibiliInput).toEqual({ url });
  expect(result.imageInput).toEqual({ urls: [], videoFrames: true });
  expect(result.videoInput).toBeUndefined();
  expect(result.quoteText).toBeUndefined();
  const command = { mode: 'create' as const, instruction: '画一张岁己海报', characters: [] };
  expect(qqImageCommandReply(result, command, { enabled: true } as QQImageConfig)).toBeUndefined();
  const bytes = Buffer.from('frame');
  const download = jest.fn();
  const loadFrames = jest.fn().mockResolvedValue([bytes]);
  const inputs = new QQImageInputs('.', 'app', download, undefined, async value => value, loadFrames);
  const signal = new AbortController().signal;
  await expect(inputs.loadForGeneration(result, signal, false)).resolves.toEqual([bytes]);
  expect(loadFrames).toHaveBeenCalledWith(result, signal);
  expect(download).not.toHaveBeenCalled();
});

test('title-only mini program cards and unrelated hosts do not resolve to a guessed video', () => {
  expect(request('做成岁己的视频', '[QQ小程序]《太阁立志传》宣传PV').videoInput?.invalid).toBe(true);
  expect(request('做成岁己的视频', 'https://evil.invalid/video/BV1wpsb67Epm/').bilibiliInput).toBeUndefined();
});

test('binds the cut reference to the download adapter and validates it before queue admission', async () => {
  const run = jest.fn().mockResolvedValue({ video: 'reference.mp4', durationSeconds: 15, startSeconds: 81, endSeconds: 96 });
  const source = new QQBilibiliInputs(run);
  const probe = jest.fn().mockResolvedValue({ durationMs: 15000, width: 1280, height: 720 });
  const inputs = new QQVideoInputs('.', 'app', undefined, probe, undefined, (req, signal) => source.video(req, signal));
  const signal = new AbortController().signal;
  await expect(inputs.load(request('截取01:21到01:36作为参考，再生成岁己的视频', url), signal)).resolves.toEqual([
    { file: 'reference.mp4', durationMs: 15000, cut: '81–96秒' }
  ]);
  expect(run).toHaveBeenCalledWith(['--url', url, '--workspace', expect.stringMatching(/^qq-bilibili-/u),
    '--anonymous', '--reference', '--start', '81', '--end', '96', '--trim-srt'], signal);
  expect(probe).toHaveBeenCalledWith('reference.mp4', signal);
});
