import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClipProgressItem, ClipProgressStatus, clipStages, clipPhases, clipWaits } from '../../core/admin/clipProgress';
import { AdminError, readText } from './AdminFiles';
import { readClipVideoMedia, readClipVideos, readClipWarning } from './AdminClipArtifacts';

const tailBytes = 64 * 1024;
function json(file: string): any { return JSON.parse(readText(file, 4 * 1024 * 1024)); }
function optionalJson(file: string): any { try { return json(file); } catch { return undefined; } }
function timestamp(value: unknown): string | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
function tail(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, start = Math.max(0, size - tailBytes), buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString('utf8');
      return start ? text.slice(text.indexOf('\n') + 1) : text;
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}

/** Only fixed labels leave the service; provider payloads, paths and raw error text do not. */
export function clipActivity(log: string | undefined, since: string | undefined, now: number): ClipProgressItem['activity'] {
  let activity: ClipProgressItem['activity'];
  for (const line of (log || '').split('\n')) {
    const match = /^\[([^\]]+)\] \[(?:LOG|WARN|ERROR)\] (.*)$/u.exec(line);
    if (!match) continue;
    const at = timestamp(match[1]);
    if (!at || Date.parse(at) < Date.parse(since || '') || Date.parse(at) > now) continue;
    const text = match[2];
    const label = /^\[resource\] ASR 正在使用资源/u.test(text) ? clipWaits.asr
      : /^\[resource\] ASR 租约等待达到上限/u.test(text) ? '语音识别等待到期，继续处理视频'
      : /^\[resource\] ASR 租约已释放/u.test(text) ? '语音识别已释放资源，继续处理视频'
      : /^\[resource\] CPU 繁忙/u.test(text) ? clipWaits.cpu
      : /\[WAIT\] 正在通过/u.test(text) ? '等待 AI 处理结果'
      : /AI clip validation rejected/u.test(text) ? '候选证据校验与修正'
      : /API调用成功/u.test(text) ? '收到 AI 处理结果'
      : /^Full-context AI input:/u.test(text) ? '全场内容选材'
      : /^\d+\. .* \d{1,2}:\d{2}(?::\d{2})? /u.test(text) ? '已生成切片，继续处理'
      : /^Review list:/u.test(text) ? '本场审核清单已生成'
      : /后台自动切片子进程完成/u.test(text) ? '本场切片流程完成' : undefined;
    if (label && (!activity || at >= activity.at)) activity = { label, at };
  }
  return activity;
}

export function clipUsage(value: any): ClipProgressItem['usage'] {
  if (value?.version !== 1 || !value.runs || typeof value.runs !== 'object' || Array.isArray(value.runs)) return;
  const rows = Object.values(value.runs) as any[];
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < 1e12;
  const tokens = ['promptTokens', 'completionTokens', 'cachedTokens'];
  if (!rows.length || rows.length > 1000 || rows.some(row => !count(row?.requests) || !row.requests
    || !count(row.unknownCostRequests) || row.unknownCostRequests > row.requests
    || !count(row.unknownUsageRequests) || row.unknownUsageRequests > row.requests
    || !Number.isFinite(row.knownEstimatedUsd) || row.knownEstimatedUsd < 0 || row.knownEstimatedUsd > 1e8
    || tokens.some(key => row[key] !== null && !count(row[key])))) return;
  const sum = (key: string) => rows.reduce((n, row) => n + (row[key] ?? 0), 0);
  const total = (key: string) => rows.some(row => row[key] !== null) ? sum(key) : null;
  return { requests: sum('requests'), unknownCostRequests: sum('unknownCostRequests'), unknownUsageRequests: sum('unknownUsageRequests'),
    knownEstimatedUsd: Number(sum('knownEstimatedUsd').toFixed(9)), promptTokens: total('promptTokens'),
    completionTokens: total('completionTokens'), cachedTokens: total('cachedTokens') };
}
interface Snapshot {
  id: string;
  kind: 'pending' | 'working' | 'done' | 'failed';
  entry: any;
  payload?: any;
  progress?: any;
  telemetry?: any;
  log?: string;
}
function liveActivity({ telemetry: x, progress }: Snapshot, now: number): ClipProgressItem['activity'] {
  const step = x?.current;
  if (x?.version !== 1 || !Number.isSafeInteger(x.pid) || x.pid !== progress?.pid || x.stage !== progress?.stage
    || !Object.hasOwn(clipStages, x.stage) || !Number.isSafeInteger(x.startedAt) || !Number.isSafeInteger(x.updatedAt)
    || !(x.startedAt >= Date.parse(progress.updatedAt)) || x.startedAt > x.updatedAt || x.updatedAt > now
    || typeof step?.phase !== 'string' || !Object.hasOwn(clipPhases, step.phase)
    || !Number.isSafeInteger(step.startedAt) || step.startedAt < x.startedAt || step.startedAt > x.updatedAt) return;
  const count = (n: unknown, max = 1e6) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max ? n : undefined;
  const frame = count(step.frame), total = count(step.total);
  const mediaMs = ['media', 'decode'].includes(step.phase) && count(step.mediaMs, 86400000);
  const mediaDurationMs = count(step.mediaDurationMs, 86400000);
  return { label: clipPhases[step.phase], at: timestamp(x.updatedAt)!, startedAt: timestamp(step.startedAt),
    stageStartedAt: timestamp(x.startedAt), index: count(step.index, 200) || undefined,
    ...(frame && total && frame <= total ? { frame, total } : {}),
    ...(mediaMs ? { mediaMs, ...(mediaDurationMs && mediaDurationMs + 500 >= mediaMs ? { mediaDurationMs } : {}),
      ...(Number.isFinite(step.speed) && step.speed >= .001 && step.speed <= 1000 ? { speed: step.speed } : {}) } : {}),
    waitReason: typeof step.reason === 'string' && Object.hasOwn(clipWaits, step.reason) ? clipWaits[step.reason as keyof typeof clipWaits] : undefined,
    waitingForAi: count(x.waitingForAi), aiFinished: count(x.aiFinished), asrWaitMs: count(x.asrWaitMs, Number.MAX_SAFE_INTEGER) };
}
export function clipProgressItem(snapshot: Snapshot, worker: ClipProgressStatus['worker'], workerPid: number | undefined, now: number): ClipProgressItem {
  const { entry, payload, progress, kind } = snapshot;
  const source = String(payload?.originalMediaPath || payload?.processedMediaPath || payload?.context?.filename || '');
  const filename = source.split(/[\\/]/u).at(-1) || '';
  const roomId = String(entry.roomId || payload?.roomId || '未知');
  const streamerName = String(payload?.context?.streamerName || payload?.context?.streamer_name
    || /(?:^|[\\/])\d+_([^\\/]+)/u.exec(source)?.[1] || `直播间 ${roomId}`).slice(0, 120);
  const enqueuedAt = timestamp(entry.enqueuedAt), updatedAt = timestamp(progress?.updatedAt);
  const ownerMismatch = !!progress?.pid && !!workerPid && progress.pid !== workerPid;
  const status = kind === 'working' ? worker === 'online' && !ownerMismatch ? 'processing' : 'interrupted'
    : kind === 'pending' ? Number(entry.nextAttemptAt) > now ? 'retry_wait' : 'pending' : kind;
  const activity = (status === 'processing' && liveActivity(snapshot, now)) || clipActivity(snapshot.log, updatedAt || enqueuedAt, now);
  const error = String(entry.lastError || progress?.lastError || entry.error || '').trim().slice(0, 1000) || undefined;
  const latest = activity?.at || updatedAt;
  const steps = payload?.earlyCampaign || progress?.stage === 'earlyCampaign' ? ['earlyCampaign']
    : progress?.stage === 'recordingJob' ? ['recordingJob'] : payload?.activityOptions || progress?.stage === 'activity' ? ['activity']
      : ['topics', 'own', 'songs', 'games', 'watch'];
  return { id: snapshot.id, roomId, streamerName,
    ...(entry.lane === 'archive' ? { lane: 'archive' } : {}),
    title: filename.replace(/\.[^.]+$/u, '').replace(/_merged$/u, '') || '场次信息暂不可读', status, enqueuedAt,
    stage: typeof progress?.stage === 'string' && Object.hasOwn(clipStages, progress.stage) ? progress.stage : undefined,
    steps, completedStages: Object.keys(progress?.completed || {}).filter(stage => Object.hasOwn(clipStages, stage)),
    updatedAt, activity, stale: status === 'interrupted' || !latest || now - Date.parse(latest) > 120_000,
    attempts: Math.max(0, Number(entry.attempts) || 0), nextAttemptAt: timestamp(entry.nextAttemptAt),
    logAvailable: snapshot.log !== undefined, progressAvailable: !!progress,
    ...(error ? { error } : {}), retryable: kind === 'failed' };
}

/** Reads existing owner files only: no queue imports, lock recovery, worker launch or publication. */
export class AdminClipProgress {
  constructor(private readonly root: string, private readonly options: {
    queueDirectory?: string; now?: () => number; isAlive?: (pid: number) => boolean;
  } = {}) {}
  private location() {
    const production = path.join(this.root, 'config/production.json');
    const config = json(fs.existsSync(production) ? production : path.join(this.root, 'config/default.json'));
    const raw = config.clipTopics?.backgroundQueue || config.backgroundClipQueue || {};
    const directory = path.resolve(this.root, this.options.queueDirectory || process.env.DANMAKU_BACKGROUND_CLIP_QUEUE_DIR
      || raw.directory || path.join(os.tmpdir(), 'danmaku-to-summary-background-clip-queue'));
    return { config, directory };
  }
  retry(id: string): { id: string; status: 'pending'; previousError?: string } {
    if (!/^[a-zA-Z0-9._-]{1,160}$/u.test(id)) throw new AdminError('自动切片任务编号无效');
    const { directory } = this.location();
    const failedPath = path.join(directory, `${id}.failed.json`);
    const pendingPath = path.join(directory, `${id}.pending.json`);
    if (!fs.existsSync(failedPath)) throw new AdminError('只有已失败的自动切片任务可以手动重试', 409);
    if (fs.existsSync(pendingPath) || fs.existsSync(path.join(directory, `${id}.working.json`))) {
      throw new AdminError('该自动切片任务已经在队列中', 409);
    }
    const entry = json(failedPath);
    if (typeof entry.payloadPath !== 'string' || !fs.existsSync(entry.payloadPath)) {
      throw new AdminError('原始切片任务或录播源不存在，无法重试', 409);
    }
    const previousError = String(entry.lastError || '').trim().slice(0, 1000) || undefined;
    const retryEntry = { ...entry, attempts: 0, nextAttemptAt: 0, lastError: undefined,
      manualRetryAt: new Date().toISOString(), ...(previousError ? { previousError } : {}) };
    const temporaryPath = path.join(directory, `.${id}.${process.pid}.retry.tmp`);
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(retryEntry, null, 2), 'utf8');
      fs.renameSync(temporaryPath, pendingPath);
      fs.unlinkSync(failedPath);
    } catch (error) {
      try { if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath); } catch { /* preserve original error */ }
      throw error;
    }
    return { id, status: 'pending', ...(previousError ? { previousError } : {}) };
  }
  media(id: string, index: string, key: string): string {
    if (!/^[a-zA-Z0-9_-]{1,120}$/u.test(id) || !/^[1-9]\d{0,2}$/u.test(index) || Number(index) > 200 || !/^[a-f0-9]{64}$/u.test(key))
      throw new AdminError('切片预览不存在', 404);
    const { config, directory } = this.location();
    for (const kind of ['working', 'done', 'failed', 'pending']) {
      const entry = optionalJson(path.join(directory, `${id}.${kind}.json`));
      if (typeof entry?.payloadPath !== 'string') continue;
      const file = readClipVideoMedia(optionalJson(entry.payloadPath), config, timestamp(entry.enqueuedAt),
        this.options.now?.() ?? Date.now(), Number(index), key);
      if (file) return file;
    }
    throw new AdminError('视频尚未生成或版本已更新，请刷新进度后重试', 404);
  }
  status(): ClipProgressStatus {
    const now = this.options.now?.() ?? Date.now();
    const { config, directory } = this.location();
    let files: string[];
    try { files = fs.readdirSync(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new AdminError('自动切片队列暂时无法读取', 503);
      files = [];
    }
    const lockFile = path.join(directory, 'worker.lock'), lock = optionalJson(lockFile);
    let heartbeatAt: string | undefined;
    try { heartbeatAt = fs.statSync(lockFile).mtime.toISOString(); } catch { /* Worker has not started or released its lock. */ }
    const workerPid = Number(lock?.pid), validPid = Number.isInteger(workerPid) && workerPid > 0;
    const worker = validPid ? (this.options.isAlive || alive)(workerPid) ? 'online' : 'offline' : heartbeatAt ? 'unknown' : 'offline';
    const active = files.filter(file => /\.(pending|working)\.json$/u.test(file)).sort();
    const endedFiles = files.filter(file => /\.(done|failed)\.json$/u.test(file)).map(file => {
      // Explicit legacy job IDs are not chronological; rank by the queue file's observed update time.
      try { return { file, at: fs.statSync(path.join(directory, file)).mtimeMs }; }
      catch { return { file, at: 0 }; }
    }).sort((a, b) => b.at - a.at || b.file.localeCompare(a.file)).slice(0, 30).map(item => item.file);
    let unreadableJobs = 0;
    const snapshots = new Map<string, ClipProgressItem | undefined>();
    const read = (file: string): ClipProgressItem | undefined => {
      if (snapshots.has(file)) return snapshots.get(file);
      snapshots.set(file, undefined);
      try {
        const entryPath = path.join(directory, file), entry = json(entryPath);
        if (!entry || typeof entry.payloadPath !== 'string') throw new Error('Invalid entry');
        const kind = /\.(pending|working|done|failed)\.json$/u.exec(file)![1] as Snapshot['kind'];
        const payload = optionalJson(entry.payloadPath), progress = optionalJson(`${entry.payloadPath}.progress.json`);
        const log = typeof entry.logPath === 'string' ? tail(entry.logPath) : undefined;
        const telemetry = kind === 'working' ? optionalJson(`${entry.payloadPath}.activity.json`) : undefined;
        const item = clipProgressItem({ id: file.replace(/\.(pending|working|done|failed)\.json$/u, ''), kind, entry, payload, progress, log, telemetry }, worker, validPid ? workerPid : undefined, now);
        item.usage = clipUsage(optionalJson(`${entry.payloadPath}.usage.json`));
        if (item.stage === 'own' || item.completedStages.includes('own')) {
          item.videos = readClipVideos(payload, config, item.enqueuedAt, now);
          item.warning = readClipWarning(payload, config, item.enqueuedAt, now);
        }
        snapshots.set(file, item);
        return item;
      } catch (error) {
        // A queue rename between listing and reading is normal; malformed extant entries remain visible as a count.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadableJobs++;
        return undefined;
      }
    };
    const queue = active.map(read).filter((item): item is ClipProgressItem => !!item)
      .sort((a, b) => Number(b.status === 'processing' || b.status === 'interrupted') - Number(a.status === 'processing' || a.status === 'interrupted')
        || Number(a.lane === 'archive') - Number(b.lane === 'archive') || a.id.localeCompare(b.id));
    const recent = endedFiles.slice(0, 3).map(read).filter((item): item is ClipProgressItem => !!item);
    let latestOutput: ClipProgressItem | undefined;
    for (const file of endedFiles) {
      const item = read(file);
      if (item?.videos?.items.some(video => video.previewKey)) { latestOutput = item; break; }
    }
    return { observedAt: new Date(now).toISOString(), worker, heartbeatAt, queue, recent, latestOutput, unreadableJobs,
      activeJobs: queue.filter(item => item.status === 'processing').length,
      queuedJobs: queue.filter(item => item.status === 'pending' || item.status === 'retry_wait').length };
  }
}
