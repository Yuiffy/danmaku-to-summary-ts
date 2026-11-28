import * as fs from 'fs/promises';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import fetch from 'node-fetch';
import { QQRequest, qqDigest } from './QQPolicy';
import { QQ_IMAGE_NORMALIZED_BYTES, qqImageAttachmentUrl } from './QQImageInputPolicy';
import { QQ_VIDEO_INPUT_LIMIT } from './QQVideoInputPolicy';
import { QQ_VIDEO_CUT_HELP, QQ_VIDEO_REFERENCE_DEFAULT_MS, QQ_VIDEO_REFERENCE_MAX_MS,
  QQVideoSelectionError, QQVideoSpan, qqVideoCutNegated, qqVideoCutRequested, qqVideoSelection, qqVideoSpans, qqVideoSpanDuration } from './QQVideoCutPolicy';
import { renderQQVideo } from './QQVideoRender';
import { QQ_VIDEO_FRAME_HELP, qqVideoFrameLabel } from './QQVideoFramePolicy';

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_EDIT_BYTES = 100 * 1024 * 1024;
const MIN_REFERENCE_MS = 2000;
export interface QQVideoSource { file: string; durationMs: number; cut?: string }
export interface QQVideoSourceMetadata { durationMs: number; pictureDurationMs?: number; width: number; height: number; hasAudio?: boolean }
export class QQVideoInputError extends Error {}
type Probe = (file: string, signal: AbortSignal) => Promise<QQVideoSourceMetadata>;
type DownloadedVideo = QQVideoSourceMetadata & QQVideoSource;
const publicError = (error: unknown) => error instanceof QQVideoInputError || error instanceof QQVideoSelectionError
  ? error.message : '视频处理暂时失败，请重新附MP4视频。';
const exec = promisify(execFile);
type GifConverter = (input: string, output: string, signal: AbortSignal) => Promise<void>;

/** Convert an authenticated GIF reference to the MP4 container required by Seedance. */
const convertGifToMp4: GifConverter = async (input, output, signal) => {
  try {
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input,
      '-an', '-vf', "scale=w='min(iw,2160)':h='min(ih,2160)':force_original_aspect_ratio=decrease,setsar=1",
      '-fps_mode', 'vfr', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output],
    { windowsHide: true, signal, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 65536 });
  } catch {
    signal.throwIfAborted();
    throw new QQVideoInputError('GIF 动图转换视频失败，请重新附 GIF 或 MP4。');
  }
};

/** Fixed local probe; no model-selected executable or options and no arbitrary output in logs. */
const probeVideo: Probe = (file, signal) => new Promise((resolve, reject) => {
  const child = spawn('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-show_entries',
    'format=duration:stream=codec_type,width,height,duration:stream_disposition=attached_pic', '-of', 'json', file],
  { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], signal });
  let output = '', size = 0;
  const timer = setTimeout(() => child.kill(), 5000);
  child.stdout.on('data', (bytes: Buffer) => { size += bytes.length; if (size > 65536) child.kill(); else output += bytes.toString('utf8'); });
  child.stderr.on('data', () => { /* Never retain media metadata or raw subprocess errors. */ });
  child.on('error', () => { clearTimeout(timer); reject(new QQVideoInputError('视频暂时无法读取，请重新附视频。')); });
  child.on('close', code => {
    clearTimeout(timer);
    try {
      if (code !== 0 || size > 65536) throw new Error();
      const value = JSON.parse(output);
      const stream = value.streams?.find((item: { codec_type?: string; disposition?: { attached_pic?: number } }) =>
        item.codec_type === 'video' && !item.disposition?.attached_pic);
      if (!stream) throw new Error();
      const duration = Number(value.format?.duration) || Number(stream.duration);
      resolve({ durationMs: Math.round(duration * 1000), width: stream.width, height: stream.height,
        pictureDurationMs: Math.round(Number(stream.duration) * 1000) || undefined,
        hasAudio: value.streams.some((item: { codec_type?: string }) => item.codec_type === 'audio') });
    } catch { reject(new QQVideoInputError('视频不是可读取的MP4，请重新附MP4视频。')); }
  });
});

/** Bounded QQ CDN download and local media validation, before any queue or provider submission. */
export class QQVideoInputs {
  constructor(private readonly root: string, private readonly app: string, private readonly transport = fetch,
    private readonly probe: Probe = probeVideo, private readonly render = renderQQVideo,
    private readonly loadBilibili?: (request: QQRequest, signal: AbortSignal) => Promise<QQVideoSource>,
    private readonly convertGif: GifConverter = convertGifToMp4) {}

  async frame(request: QQRequest, signal: AbortSignal): Promise<{ file: string; bytes: Buffer; label: string }> {
    const frame = request.videoFrame;
    if (!frame || 'invalid' in frame || request.videoInput?.urls.length !== 1 || request.videoInput.invalid) {
      throw new QQVideoInputError(QQ_VIDEO_FRAME_HELP);
    }
    const [source] = await this.download(request, signal);
    const duration = source.pictureDurationMs ?? source.durationMs;
    if ('timeMs' in frame && frame.timeMs >= duration) throw new QQVideoInputError('取帧时间超出原视频，请指定更早的时间。');
    const last = 'last' in frame;
    const seek = 'timeMs' in frame ? frame.timeMs : last ? Math.max(0, duration - 3000) : 0;
    const select = 'frame' in frame ? `select=eq(n\\,${frame.frame - 1}),` : '';
    const label = qqVideoFrameLabel(frame);
    const directory = path.dirname(source.file);
    const file = path.join(directory, `frame-${qqDigest(JSON.stringify([source.file, frame]))}.png`);
    const staging = path.join(directory, `frame-${randomUUID()}.partial.png`);
    try {
      await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-filter_threads', '1',
        '-protocol_whitelist', 'file', '-f', 'mov', '-threads', '1',
        '-ss', (seek / 1000).toFixed(3), '-i', source.file, '-map', '0:V:0',
        '-vf', select + "scale=w='min(iw,1600)':h='min(ih,1600)':force_original_aspect_ratio=decrease,setsar=1",
        '-an', '-fps_mode', 'passthrough', '-c:v', 'png', '-threads', '1',
        ...(last ? ['-update', '1'] : ['-frames:v', '1']), staging],
      { windowsHide: true, signal, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 65536 });
      if ((await fs.stat(staging)).size > QQ_IMAGE_NORMALIZED_BYTES) {
        throw new QQVideoInputError('截帧图片过大，请试试其他帧。');
      }
      const bytes = await fs.readFile(staging);
      signal.throwIfAborted();
      await fs.rename(staging, file);
      return { file, bytes, label };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof QQVideoInputError) throw error;
      throw new QQVideoInputError(`未能提取${label}，请检查帧号或时间点是否在原视频内。`);
    } finally {
      await fs.unlink(staging).catch(() => {});
    }
  }

  async load(request: QQRequest, signal: AbortSignal): Promise<QQVideoSource[]> {
    try {
      const bilibili = !!request.videoInput?.bilibili;
      const { selection } = qqVideoSelection(request.text);
      if (!bilibili && !selection && qqVideoCutRequested(request.text, !!request.videoInput)) throw new QQVideoInputError(QQ_VIDEO_CUT_HELP);
      if (!bilibili && selection && request.videoInput?.urls.length !== 1) throw new QQVideoInputError('指定截取区间时，请附上或引用一段原视频。');
      const sources = bilibili ? [await this.bilibili(request, signal)] : await this.download(request, signal);
      if (!bilibili && sources.length === 1) {
        const [source] = sources;
        if (source.durationMs > QQ_VIDEO_REFERENCE_MAX_MS && qqVideoCutNegated(request.text)) {
          throw new QQVideoInputError('参考视频最多15.4秒，请提供一段符合时长的原片。');
        }
        const spans = selection ? qqVideoSpans(selection, source.durationMs) :
          source.durationMs > QQ_VIDEO_REFERENCE_MAX_MS ? [{ startMs: 0, endMs: QQ_VIDEO_REFERENCE_DEFAULT_MS }] : undefined;
        if (spans) {
          const duration = qqVideoSpanDuration(spans);
          if (duration < MIN_REFERENCE_MS || duration > QQ_VIDEO_REFERENCE_MAX_MS) throw new QQVideoInputError('截取后的参考视频总时长需为2—15.4秒。');
          sources[0] = await this.cut(source, spans, MAX_BYTES, signal);
        }
      }
      if (sources.some(source => source.durationMs < MIN_REFERENCE_MS || source.durationMs > QQ_VIDEO_REFERENCE_MAX_MS ||
        ![source.width, source.height].every(edge => Number.isInteger(edge) && edge >= 200 && edge <= 2160))) {
        throw new QQVideoInputError('参考视频需为2—15.4秒、宽高200—2160像素的MP4。');
      }
      if (sources.reduce((sum, source) => sum + source.durationMs, 0) > QQ_VIDEO_REFERENCE_MAX_MS) {
        throw new QQVideoInputError('参考视频总时长最多15.4秒，请选一段视频并指定截取时间。');
      }
      signal.throwIfAborted();
      return sources.map(({ file, durationMs, cut }) => ({ file, durationMs, ...(cut ? { cut } : {}) }));
    } catch (error) {
      signal.throwIfAborted();
      throw new QQVideoInputError(`${publicError(error)}本次未提交生成。`);
    }
  }

  async edit(request: QQRequest, signal: AbortSignal): Promise<{ text: string; video?: QQVideoSource }> {
    try {
      if (request.videoInput?.bilibili) {
        const video = await this.bilibili(request, signal);
        return { text: `剪辑完成，取B站原片${video.cut}。`, video };
      }
      const { selection } = qqVideoSelection(request.text);
      if (!selection || request.videoInput?.urls.length !== 1 || request.videoInput.invalid) return { text: QQ_VIDEO_CUT_HELP };
      const [source] = await this.download(request, signal);
      const spans = qqVideoSpans(selection, source.durationMs);
      const video = await this.cut(source, spans, MAX_EDIT_BYTES, signal);
      return { text: `剪辑完成，成片约${Number((video.durationMs / 1000).toFixed(2))}秒。`, video };
    } catch (error) {
      signal.throwIfAborted();
      return { text: publicError(error) };
    }
  }

  private async bilibili(request: QQRequest, signal: AbortSignal): Promise<DownloadedVideo> {
    if (!this.loadBilibili) throw new QQVideoInputError('B站视频素材暂时不可用。');
    const video = await this.loadBilibili(request, signal).catch(error => {
      signal.throwIfAborted();
      throw new QQVideoInputError((error as Error).message);
    });
    return { ...video, ...await this.probe(video.file, signal) };
  }

  private async cut(source: DownloadedVideo, spans: QQVideoSpan[], maxBytes: number, signal: AbortSignal): Promise<DownloadedVideo & { cut: string }> {
    const durationMs = qqVideoSpanDuration(spans);
    if (durationMs > 180000 || spans.some(({ startMs, endMs }) => endMs - startMs < 100)) {
      throw new QQVideoInputError('每段剪辑须至少0.1秒，成片请控制在3分钟以内。');
    }
    const file = path.join(path.dirname(source.file), `cut-${qqDigest(JSON.stringify([source.file, spans]))}.mp4`);
    const staged = path.join(path.dirname(file), `cut-${randomUUID()}.partial.mp4`);
    try {
      await this.render(source.file, staged, spans, !!source.hasAudio, maxBytes, signal);
      const stat = await fs.stat(staged);
      if (stat.size > maxBytes) throw new QQVideoInputError('剪辑成片超过QQ可处理的文件大小，请缩短区间。');
      const metadata = await this.probe(staged, signal);
      if (!Number.isFinite(metadata.durationMs) || Math.abs(metadata.durationMs - durationMs) > 40 * spans.length ||
        (!!source.hasAudio && !metadata.hasAudio)) throw new Error();
      signal.throwIfAborted();
      await fs.rename(staged, file);
      return { ...metadata, file, cut: spans.map(({ startMs, endMs }) => `${startMs / 1000}–${endMs / 1000}秒`).join('、') };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof QQVideoInputError) throw error;
      throw new QQVideoInputError('剪辑没有完成，请缩短区间或重新附MP4视频。');
    } finally {
      await fs.unlink(staged).catch(() => {});
    }
  }

  private async download(request: QQRequest, signal: AbortSignal): Promise<DownloadedVideo[]> {
    signal.throwIfAborted();
    if (request.scope !== 'group' || !request.videoInput || request.videoInput.invalid ||
      !request.videoInput.urls.length || request.videoInput.urls.length > QQ_VIDEO_INPUT_LIMIT) {
      throw new QQVideoInputError('引用视频不可用或超过3段，请在新消息直接附视频与要求。');
    }
    const directory = path.join(this.root, 'data/runtime/qqbot/video-inputs', this.app, request.key);
    const results: DownloadedVideo[] = [];
    try {
      for (const value of request.videoInput.urls) {
        signal.throwIfAborted();
        const url = qqImageAttachmentUrl(value);
        if (!url) throw new Error();
        const response = await this.transport(url, { method: 'GET', redirect: 'error', signal: signal as any, timeout: 20000, size: MAX_BYTES });
        if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new QQVideoInputError('原视频每段最多50MB。');
        const contentType = response.headers.get('content-type') || '';
        if (!response.ok || !/^(?:video\/|image\/gif(?:;|$)|application\/octet-stream(?:;|$))/iu.test(contentType)) throw new Error();
        const bytes = await response.buffer();
        await fs.mkdir(directory, { recursive: true });
        const digest = qqDigest(bytes);
        const isGif = /^image\/gif(?:;|$)/iu.test(contentType) || bytes.subarray(0, 6).toString('ascii').match(/^GIF(?:87a|89a)$/u);
        if (bytes.length > MAX_BYTES || bytes.length < 12 || (!isGif && bytes.toString('ascii', 4, 8) !== 'ftyp')) throw new Error();
        const file = path.join(directory, `video-${digest}.mp4`);
        if (isGif) {
          const gif = path.join(directory, `source-${digest}.gif`);
          const staged = path.join(directory, `video-${digest}.${randomUUID()}.partial.mp4`);
          await fs.writeFile(gif, bytes);
          try {
            await this.convertGif(gif, staged, signal);
            if ((await fs.stat(staged)).size > MAX_BYTES) throw new QQVideoInputError('GIF 转换后的视频超过50MB，请缩短或压缩动图。');
            await fs.rename(staged, file);
          } finally { await fs.unlink(staged).catch(() => {}); }
        } else {
          await fs.writeFile(file, bytes);
        }
        const metadata = await this.probe(file, signal);
        if (!Number.isFinite(metadata.durationMs) || metadata.durationMs <= 0) throw new Error();
        results.push({ file, ...metadata });
      }
      signal.throwIfAborted();
      return results;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof QQVideoInputError) throw error;
      throw new QQVideoInputError('没有读到可用视频，请在新消息直接附MP4视频与要求。');
    }
  }
}
