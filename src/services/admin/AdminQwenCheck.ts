import { execFile } from 'child_process';
import * as path from 'path';
import { CheckWindow, QwenView } from '../../core/admin/qwenCheck';
import { subtitleRows } from '../../core/admin/subtitles';
import { AdminClipStore } from './AdminClipStore';
import { AdminJobs } from './AdminJobs';
import { AdminError, atomicJson, readJson } from './AdminFiles';

interface Input { file: string; roomId: string; start: number; duration: number; windows: number[][] }
export function qwenRunner(root: string, ffmpeg: () => string) {
  return (input: Input) => new Promise<string[]>((resolve, reject) => {
    const child = execFile(process.env.ADMIN_PYTHON || 'python', ['-X', 'utf8', path.join(root, 'src/scripts/python/clip_qwen_check.py')],
      { cwd: root, windowsHide: true, timeout: 360000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          const message = err.code === 75 ? '检测到游戏、CUDA 不可用或空闲显存不足 5 GiB，请检查后重试'
            : err.code === 76 ? '本机未安装 Qwen3-ASR 0.6B 或独立依赖'
              : err.code === 77 ? '音频比字幕短，请检查时间范围' : 'Qwen 校对失败，请检查音频、CUDA 和本地模型';
          reject(new Error(message)); return;
        }
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Qwen 返回格式错误')); }
      });
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ ...input, ffmpeg: ffmpeg() }));
  });
}

const action = 'qwen-check';
const normalize = (text: string) => text.replace(/[\s\p{P}]/gu, '').toLowerCase();

export class AdminQwenCheck {
  constructor(private directory: string, private clips: Pick<AdminClipStore, 'detail' | 'asset'>,
    private jobs: AdminJobs, private run: (input: Input) => Promise<string[]>) {}

  private file(id: string) {
    if (!/^[1-9]\d{0,8}$/u.test(id)) throw new AdminError('切片编号无效');
    return path.join(this.directory, id + '.json');
  }
  view(id: string): QwenView {
    const saved: QwenView | null = readJson(this.file(id), null);
    const job = this.jobs.latest(action, id);
    if (!job) return saved || { revision: '' };
    return { revision: job.revision || '', job: { status: job.status, output: job.output },
      rows: saved?.revision === job.revision ? saved?.rows : undefined };
  }
  start(id: string, revision: string) {
    const file = this.file(id);
    const check = () => {
      const detail = this.clips.detail(id);
      if (detail.category !== 'clip' || detail.revision !== revision) throw new AdminError('切片已变化，请刷新后再校对', 409);
      return detail;
    };
    const detail = check();
    const previous = this.jobs.latest(action, id);
    if (previous && ['running', 'queued'].includes(previous.status)) throw new AdminError('校对任务正在处理', 409);
    const media = detail.media && !detail.pendingRebuild && this.clips.asset(id, 'media');
    const source = detail.source;
    const audio = media || (source.available && !detail.evidence.creativeResult && this.clips.asset(id, 'source'));
    if (!audio) throw new AdminError('缺少对应音频，请先准备成片');
    const groups: CheckWindow[] = [];
    for (const cue of subtitleRows(detail.subtitles)) {
      const last = groups.at(-1);
      if (cue.end > 600 || cue.end - cue.at > 30 || (last && cue.at < last.start)) throw new AdminError('请使用 10 分钟内、时间轴正常的短切片');
      if (last && cue.end - last.start <= 22 && cue.at - last.end <= 2) {
        last.text += ' ' + cue.text;
        last.end = Math.max(last.end, cue.end);
      } else groups.push({ start: cue.at, end: cue.end, text: cue.text });
    }
    if (!groups.length || groups.length > 80) throw new AdminError('请先准备可修改字幕，最多校对 80 个语音段');
    const end = Math.max(...groups.map(row => row.end));
    const duration = media ? end : Math.min(end, source.end - source.start);
    if (duration <= 0 || end - duration > 1.5 || groups.some(g => g.start >= duration)) throw new AdminError('字幕超出原片范围');
    const input = { file: audio, start: media ? 0 : source.start, duration, roomId: detail.clip.roomId,
      windows: groups.map(g => [g.start, Math.min(duration, g.end)]) };
    return this.jobs.submitOperation(action, id, { revision }, async output => {
      check();
      const texts = await this.run(input);
      if (!Array.isArray(texts) || texts.length !== groups.length || texts.some(t => typeof t !== 'string' || t.length > 2000))
        throw new AdminError('校对结果不完整');
      const rows = groups.map((g, i) => ({ ...g, heard: texts[i], different: normalize(g.text) !== normalize(texts[i]) }));
      check();
      atomicJson(file, { revision, rows });
      output('校对完成，已保留原字幕');
      return 0;
    });
  }
}
