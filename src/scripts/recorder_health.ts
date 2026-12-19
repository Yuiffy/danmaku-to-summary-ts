import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LoginProbe } from '../services/admin/BilibiliLoginProbe';

interface HealthOptions {
  enabled?: boolean;
  recorderStatePath?: string;
  monitorStatePath?: string;
  intervalMs?: number;
  roomIds?: string[];
}
interface CookieFiles { enabled: boolean; sourcePath: string; recorderConfigPath: string; }
interface Guard {
  phase: string; blocked: boolean; heartbeatAt: number; watchdogPid: number;
  lastSeen?: { observedAt: number; pid: number }; notices: { sentAt?: number }[];
  cookieSync?: { status: string; checkedAt?: number };
}
interface Monitor { sourceFailure?: unknown; incidents: Record<string, unknown>; outbox: unknown[]; }
interface Relay {
  at: string; source: string; connected: boolean; roomCount: number; readyRooms: number;
  rooms: { roomId: string; connected: boolean; ownerUid: string }[];
}
interface Checks {
  isWatchdogState(value: unknown): boolean;
  isMonitorState(value: unknown): boolean;
  readCookieSyncPlan(files: CookieFiles): { changed: boolean };
  probe(cookie: string, signal: AbortSignal): Promise<LoginProbe>;
  alive(pid: number): boolean;
}

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return undefined; }
}

/** Independent of the watchdog/monitor processes. No credential or exception text is rendered. */
export async function dailyRecorderHealth(root: string, options: HealthOptions, checks: Checks, now = Date.now()) {
  const runtime = join(root, 'data/runtime');
  const settings = read<{ enabled: boolean; cookieSync?: CookieFiles & { intervalMs?: number } }>(
    join(runtime, 'recorder_watchdog.settings.json'));
  const guard = read<Guard>(resolve(root, options.recorderStatePath || 'data/runtime/recorder_watchdog.state.json'));
  const monitorFile = resolve(root, options.monitorStatePath || 'data/runtime/recorder_log_monitor.json');
  const monitor = read<Monitor>(monitorFile);
  const vote = read<{ statePath?: string }>(join(runtime, 'live-vote.json'));
  const relayFile = resolve(root, vote?.statePath || 'data/runtime/live-vote.state.json');
  // The relay currently truncates then rewrites this small snapshot in place.
  const relay = read<Relay>(relayFile) ?? await delay(200).then(() => read<Relay>(relayFile));
  const fresh = (t: number | undefined, ttl: number) => typeof t === 'number' && t <= now + 60000 && t >= now - ttl;
  const lines: string[] = [];
  const problems: string[] = [];
  const issue = (message: string) => problems.push(message);
  const guardOk = settings?.enabled && guard && checks.isWatchdogState(guard) &&
    guard.phase === 'healthy' && !guard.blocked && fresh(guard.heartbeatAt, 120000) &&
    fresh(guard.lastSeen?.observedAt, 120000) && checks.alive(guard.watchdogPid) && checks.alive(guard.lastSeen!.pid);
  if (!guardOk) issue(guard?.phase === 'paused' ? '守护已暂停' : '守护未运行、进程异常或心跳失效');
  else if (guard.notices.some(n => !n.sentAt)) issue('守护有未送达通知');
  let mtime = 0;
  try { mtime = statSync(monitorFile).mtimeMs; } catch { /* reported below */ }
  const monitorOk = options.enabled && monitor && checks.isMonitorState(monitor) &&
    fresh(mtime, Math.max(180000, 3 * (options.intervalMs || 60000))) && !monitor.sourceFailure;
  if (!monitorOk) issue('弹幕告警未启用、状态失效或日志不可读');
  else {
    const open = Object.keys(monitor.incidents).length;
    if (open) issue(`弹幕告警有 ${open} 项未恢复`);
    if (monitor.outbox.length) issue(`弹幕告警有 ${monitor.outbox.length} 条未送达`);
  }
  lines.push(`守护${guardOk ? '正常' : '异常'}，弹幕监控${monitorOk ? '运行中' : '异常'}`);

  const rooms = relay?.rooms;
  if (relay?.source !== 'recorder' || relay.connected !== true || !fresh(Date.parse(relay.at), 600000) ||
      !Array.isArray(rooms) || !rooms.length || rooms.length !== relay.roomCount ||
      rooms.some(r => !r || !/^\d+$/.test(r.roomId) || typeof r.connected !== 'boolean') ||
      new Set(rooms.map(r => r.roomId)).size !== rooms.length) {
    issue('弹幕连接状态未知，转发器离线或房间快照过期');
  } else {
    const ready = rooms.filter(r => r.connected && /^[1-9]\d*$/.test(r.ownerUid)).length;
    const tracked = (options.roomIds || []).map(String).filter(id => /^\d+$/.test(id));
    const details = tracked.map(id => {
      const room = rooms.find(r => r.roomId === id);
      return id + (room?.connected ? ' 已连接' : room ? ' 已断开' : ' 未上报');
    });
    lines.push([`弹幕就绪 ${ready}/${rooms.length} 间`, ...details].join('，'));
    if (ready !== rooms.length || ready !== relay.readyRooms || tracked.some(id => !rooms.some(r => r.roomId === id && r.connected))) {
      issue('有房间未就绪或连接信息不一致');
    }
  }

  const sync = settings?.cookieSync;
  if (!sync?.enabled) issue('登录态自动同步未启用或配置缺失');
  else {
    try {
      const plan = checks.readCookieSyncPlan(sync);
      const delayed = guard?.cookieSync?.status === 'waiting_for_idle';
      if (plan.changed) issue(delayed ? '录制中，登录态等待空闲同步' : '录播姬登录态与主账号尚未同步');
      else if (guard?.cookieSync?.status !== 'current' ||
          !fresh(guard.cookieSync.checkedAt, Math.max(180000, 3 * (sync.intervalMs || 60000)))) issue('登录态同步检查异常或已过期');
      const cookie = read<{ global?: { Cookie?: { Value?: string } } }>(sync.recorderConfigPath)?.global?.Cookie?.Value;
      if (!cookie || typeof cookie !== 'string') throw new Error('missing cookie');
      const status = await checks.probe(cookie, AbortSignal.timeout(10000));
      const expected = /(?:^|;)\s*DedeUserID=(\d+)(?:;|$)/.exec(cookie)?.[1];
      if (status.login === 'invalid') issue('录播姬登录态已失效');
      else if (status.login !== 'valid' || !expected || expected !== status.uid) issue('录播姬登录态无法确认');
      else {
        lines.push(plan.changed ? '录播姬当前登录有效' : '录播姬登录有效，与主账号一致');
        if (status.refresh === 'needed') issue('主账号需要刷新登录态');
        if (status.refresh === 'unavailable') issue('登录态刷新需求未知');
      }
    } catch { issue('登录态检查失败，请检查配置和账号一致性'); }
  }
  return [problems.length ? '⚠️ 录播姬巡检有异常' : '✅ 录播姬巡检正常',
    ...lines.map(line => '> ' + line), ...problems.map(p => '> ⚠️ ' + p)].join('\n');
}
