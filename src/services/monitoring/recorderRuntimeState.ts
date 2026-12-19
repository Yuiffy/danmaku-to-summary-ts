import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// The source-executed watchdog and the compiled monitor use the same v1 checks.
type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const optionalTime = (value: unknown) => value == null || time(value);

export function isWatchdogState(value: unknown): value is Json {
  return record(value) && value.version === 1 && typeof value.blocked === 'boolean' &&
    Array.isArray(value.attempts) && value.attempts.every(time) &&
    Array.isArray(value.notices) && value.notices.every(n => record(n) && typeof n.key === 'string' &&
      typeof n.content === 'string' && optionalTime(n.sentAt) && optionalTime(n.nextAttemptAt));
}

export function isMonitorState(value: unknown): value is Json {
  return record(value) && value.version === 1 && time(value.cursorAt) && Array.isArray(value.cursorIds) &&
    value.cursorIds.every(id => typeof id === 'string') && record(value.incidents) &&
    Object.values(value.incidents).every(i => record(i) && (i.kind === 'api' || i.kind === 'connection') &&
      typeof i.identity === 'string' && typeof i.target === 'string' && time(i.startedAt) &&
      time(i.latestAt) && optionalTime(i.lastQueuedAt)) &&
    Array.isArray(value.outbox) && value.outbox.every(n => record(n) && typeof n.id === 'string' && typeof n.content === 'string') &&
    (value.sourceFailure == null || (record(value.sourceFailure) && time(value.sourceFailure.startedAt) &&
      optionalTime(value.sourceFailure.lastQueuedAt)));
}

/** Only recover malformed data. Never reset a future schema or hide a file-access failure.
 * Keep the original in place until its replacement can be committed atomically. */
export function readRuntimeState(file: string, valid: (value: unknown) => boolean) {
  let bytes: Buffer;
  try { bytes = readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' as const };
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  if (valid(value)) return { status: 'ok' as const, value };
  if (record(value) && value.version != null && value.version !== 1) throw new Error('Unsupported recorder state version');
  const backup = file + '.corrupt-' + createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  try { writeFileSync(backup, bytes, { flag: 'wx', flush: true, mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !readFileSync(backup).equals(bytes)) throw error;
  }
  return { status: 'corrupt' as const };
}
