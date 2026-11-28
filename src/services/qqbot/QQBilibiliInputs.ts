import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { QQRequest } from './QQPolicy';
import { unsafeComment } from '../bilibili/comment-replies/CommentPolicy';
import { qqVideoCutNegated, qqVideoCutRequested, qqVideoSelection, QQ_VIDEO_REFERENCE_MAX_MS } from './QQVideoCutPolicy';

interface Assets {
  video?: string;
  durationSeconds?: number;
  startSeconds: number;
  endSeconds?: number;
  frames: { file: string }[];
  subtitles: Record<string, string>;
  trimmedSubtitle?: string;
}
const MISSING_SOURCE = '请附上一个B站视频链接或BV号。QQ分享卡片需要带有可读取的原视频链接。';

/** The Python adapter owns workspace paths and accepts only canonical Bilibili targets. */
export class QQBilibiliInputs {
  constructor(private readonly run: (args: string[], signal: AbortSignal) => Promise<unknown>) {}

  async video(request: QQRequest, signal: AbortSignal) {
    const result = await this.load(request, 'video', signal);
    if (!result.video || !result.durationSeconds) throw new Error('未能读取B站参考片段，请检查链接和原片时间。');
    return { file: result.video, durationMs: Math.round(result.durationSeconds * 1000),
      cut: `${result.startSeconds}–${result.endSeconds}秒` };
  }

  async images(request: QQRequest, signal: AbortSignal) {
    const result = await this.load(request, 'image', signal);
    if (!result.frames.length) throw new Error('未能从B站视频抽帧。');
    return Promise.all(result.frames.map(({ file }) => this.read(file, 10 * 1024 * 1024)));
  }

  async subtitlePreview(request: QQRequest, signal: AbortSignal): Promise<string> {
    const result = await this.load(request, 'subtitles', signal);
    const languages = Object.keys(result.subtitles);
    if (!languages.length) return '该视频没有返回可读取的B站字幕。';
    const language = languages.find(value => value.startsWith('zh')) || languages.find(value => value.startsWith('ai-zh')) || languages[0];
    const file = result.endSeconds == null ? result.subtitles[language] : result.trimmedSubtitle;
    if (!file) return '所选区间内没有可读取的B站字幕。';
    const srt = (await this.read(file, 1024 * 1024)).toString('utf8');
    const lines = srt.split(/\r?\n/u).map(line => line.replace(/[@\p{Cc}\p{Cf}]/gu, '').trim())
      .filter(line => line && !/^\d+$/u.test(line) && !line.includes(' --> ') && !unsafeComment(line));
    const excerpt = Array.from(lines.join(' ')).slice(0, 200).join('');
    return excerpt ? `B站字幕摘录（${language}） ${excerpt}` : '没有可展示的字幕文本。';
  }

  private async load(request: QQRequest, kind: 'video' | 'image' | 'subtitles', signal: AbortSignal) {
    const url = request.bilibiliInput?.url;
    if (request.scope !== 'group' || !url) throw new Error(MISSING_SOURCE);
    const { selection } = qqVideoSelection(request.text);
    const rangeHelp = 'B站参考请指定一个连续时间段，例如“截取00:05到00:12”。参考片段最多15.4秒。';
    if ((kind !== 'subtitles' && !selection && (qqVideoCutNegated(request.text) || qqVideoCutRequested(request.text))) ||
        (selection && selection.kind !== 'head' && (selection.kind !== 'keep' || selection.spans.length !== 1))) throw new Error(rangeHelp);
    const spans = selection?.kind === 'keep' ? selection.spans :
      selection?.kind === 'head' ? [{ startMs: 0, endMs: selection.durationMs }] : [];
    const span = spans[0];
    if (span && (span.endMs <= span.startMs || span.endMs - span.startMs > QQ_VIDEO_REFERENCE_MAX_MS)) throw new Error(rangeHelp);
    const args = ['--url', url, '--workspace', `qq-bilibili-${randomUUID()}`, '--anonymous', '--reference'];
    if (span) args.push('--start', String(span.startMs / 1000), '--end', String(span.endMs / 1000), '--trim-srt');
    if (kind === 'image') args.push('--sample-reference');
    if (kind === 'subtitles') args.push('--subs-only');
    try { return await this.run(args, signal) as Assets; }
    catch { signal.throwIfAborted(); throw new Error('B站素材暂时无法读取，请检查视频是否公开以及截取区间。'); }
  }

  private async read(file: string, limit: number) {
    const stat = await fs.stat(file);
    if (!path.isAbsolute(file) || !stat.isFile() || stat.size > limit) throw new Error('B站素材文件无法读取。');
    return fs.readFile(file);
  }
}
