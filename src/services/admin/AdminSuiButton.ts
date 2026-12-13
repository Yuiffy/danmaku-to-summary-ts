import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_SUI_LIVE_URL, SuiButtonTask, defaultButtonCategory, defaultButtonText, isSuiButtonCategory, validButtonWindow } from '../../core/suiButton';
import { AdminError, atomicJson, digest, readJson } from './AdminFiles';

interface Queue { version: 1; nextId: number; tasks: SuiButtonTask[] }
const empty = (): Queue => ({ version: 1, nextId: 1, tasks: [] });

export class AdminSuiButton {
  constructor(private readonly root: string, private readonly workspaceRoot: string, private readonly outputRoot: string) {}
  private queuePath() { return path.join(this.root, 'data/runtime/sui_button_queue.json'); }
  private queue(): Queue { return readJson(this.queuePath(), empty()); }
  private save(queue: Queue) { atomicJson(this.queuePath(), queue); }
  private task(id: string): SuiButtonTask {
    return this.taskFromQueue(this.queue(), id);
  }
  private taskFromQueue(queue: Queue, id: string): SuiButtonTask {
    if (!/^sui-button-\d+$/u.test(id)) throw new AdminError('按钮任务 ID 无效');
    const task = queue.tasks.find(row => row.id === id);
    if (!task) throw new AdminError('按钮任务不存在', 404);
    return task;
  }
  private checked(file: string | undefined, extensions: string[]): string | undefined {
    if (!file) return undefined;
    const resolved = path.resolve(file), roots = [this.workspaceRoot, this.outputRoot].map(item => path.resolve(item));
    if (!roots.some(root => resolved === root || resolved.startsWith(`${root}${path.sep}`)) || !fs.existsSync(resolved)) return undefined;
    if (!extensions.includes(path.extname(resolved).toLowerCase())) return undefined;
    return resolved;
  }
  list() {
    const tasks = this.queue().tasks.slice().reverse();
    return { total: tasks.length, tasks: tasks.map(task => ({ ...task, sourceVideoPath: undefined, audioPath: undefined, outputPath: undefined })) };
  }
  detail(id: string) {
    const task = this.task(id);
    return { task: { ...task, sourceVideoPath: undefined, audioPath: undefined, outputPath: undefined },
      source: !!this.checked(task.sourceVideoPath, ['.mp4', '.mkv', '.webm', '.flv']), audio: !!this.checked(task.audioPath, ['.mp3', '.wav', '.m4a']),
      output: !!this.checked(task.outputPath, ['.mp3', '.wav', '.m4a']), revision: digest(JSON.stringify(task)) };
  }
  assertRevision(id: string, revision: unknown): void {
    if (this.detail(id).revision !== revision) throw new AdminError('按钮任务已变化，请刷新后再操作', 409);
  }
  asset(id: string, kind: 'source' | 'audio' | 'output') {
    const task = this.task(id);
    const file = this.checked(kind === 'source' ? task.sourceVideoPath : kind === 'audio' ? task.audioPath : task.outputPath,
      kind === 'source' ? ['.mp4', '.mkv', '.webm', '.flv'] : ['.mp3', '.wav', '.m4a']);
    if (!file) throw new AdminError('按钮素材不存在', 404);
    return file;
  }
  add(input: any): SuiButtonTask {
    const sourceUrl = String(input?.sourceUrl || '').trim();
    if (!/^https?:\/\/(?:www\.)?bilibili\.com\/video\//u.test(sourceUrl) && !/^https?:\/\/b23\.tv\//u.test(sourceUrl)) throw new AdminError('只支持 B 站视频链接');
    const queue = this.queue(), now = new Date().toISOString();
    const label = String(input.label || '岁己按钮音声').trim().slice(0, 80);
    const category = isSuiButtonCategory(input.category) ? input.category : defaultButtonCategory();
    const task: SuiButtonTask = { id: `sui-button-${String(queue.nextId++).padStart(5, '0')}`, status: 'awaiting_source_review', createdAt: now, updatedAt: now,
      sourceUrl, label, category, buttonText: defaultButtonText(String(input.buttonText || label)), sourceLiveUrl: DEFAULT_SUI_LIVE_URL, sourceLiveTitle: '岁己直播间', remoteSubmissionStatus: 'not_submitted', requestOrigin: 'web', ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}) };
    queue.tasks.push(task); this.save(queue); return task;
  }
  updateSourceReview(id: string, input: any) {
    const queue = this.queue(), task = this.taskFromQueue(queue, id);
    if (digest(JSON.stringify(task)) !== input?.revision) throw new AdminError('按钮任务已变化，请刷新后再操作', 409);
    const start = Number(input.start), end = Number(input.end);
    if (!validButtonWindow(start, end, task.sourceDuration)) throw new AdminError('请提供有效的音频区间');
    if (!this.checked(task.sourceVideoPath, ['.mp4', '.mkv', '.webm', '.flv'])) throw new AdminError('原视频尚未获取');
    task.candidateStart = start; task.candidateEnd = end; task.sourceReviewedAt = new Date().toISOString(); task.sourceReviewNote = String(input.note || '').slice(0, 1000);
    task.status = 'cut_queued'; task.updatedAt = new Date().toISOString(); this.save(queue);
    return task;
  }
  approve(id: string, input: any) {
    const queue = this.queue(), task = this.taskFromQueue(queue, id);
    if (digest(JSON.stringify(task)) !== input?.revision) throw new AdminError('按钮音频已变化，请刷新后再操作', 409);
    if (task.status !== 'awaiting_audio_review' || !this.checked(task.audioPath, ['.mp3', '.wav', '.m4a'])) throw new AdminError('按钮音频尚未准备好', 409);
    task.label = String(input.label || task.label).trim().slice(0, 80) || task.label;
    if (isSuiButtonCategory(input.category)) task.category = input.category;
    task.buttonText = defaultButtonText(String(input.buttonText || task.buttonText || task.label));
    task.sourceMetadata = { videoUrl: task.canonicalUrl || task.sourceUrl, liveUrl: task.sourceLiveUrl, liveTitle: task.sourceLiveTitle,
      title: task.sourceTitle, author: task.sourceAuthor, start: task.candidateStart, end: task.candidateEnd };
    task.status = 'approved'; task.audioReviewedAt = new Date().toISOString(); task.audioReviewNote = String(input.note || '').slice(0, 1000); task.updatedAt = new Date().toISOString();
    this.save(queue); return task;
  }
  reject(id: string, note: string) {
    const queue = this.queue(), task = this.taskFromQueue(queue, id); task.status = 'rejected'; task.error = String(note || '人工退回').slice(0, 1000); task.updatedAt = new Date().toISOString(); this.save(queue); return task;
  }
  workspaceRootPath() { return this.workspaceRoot; }
  outputRootPath() { return this.outputRoot; }
}
