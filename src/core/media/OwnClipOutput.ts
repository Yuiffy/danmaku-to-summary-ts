import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

// Archive and active roots may differ for the same recording.
const recording = (media: string) => path.win32.basename(media).toLowerCase();

export function ownClipDirectory(root: string, media: string): string {
  const name = recording(media);
  const stamp = name.match(/(?<!\d)\d{8}-\d{6}(?!\d)/u)?.[0] ?? 'recording';
  return path.join(root, `${stamp}-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`);
}

export function isOwnClipSession(name: string): boolean {
  return /^(?:\d{8}-\d{6}|recording)-[a-f0-9]{12}$/u.test(name);
}

export function hasClipDirectory(directory: string): boolean {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe clip directory: ${directory}`);
  return true;
}

const receipts: Record<string, (data: any) => unknown> = {
  'PLAN.json': data => data?.source?.mediaPath,
  'PLAN_PROGRESS.json': data => data?.source?.media,
  'REVIEW_STATE.json': data => data?.metadata?.source?.mediaPath,
};

function ownership(directory: string, media: string): 'empty' | 'same' | 'conflict' {
  let found = false;
  for (const [name, source] of Object.entries(receipts)) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) return 'conflict';
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
    let value: unknown;
    try { value = source(JSON.parse(text)); } catch { return 'conflict'; }
    if (typeof value !== 'string' || recording(value) !== recording(media)) return 'conflict';
    found = true;
  }
  return found ? 'same' : 'empty';
}

export function resolveOwnClipOutput(root: string, media: string): string {
  const session = ownClipDirectory(root, media);
  if (!hasClipDirectory(root)) return session;
  if (hasClipDirectory(session)) {
    if (ownership(session, media) === 'conflict') throw new Error(`Conflicting clip source: ${session}`);
    return session;
  }
  // Keep old review links and lock paths only when the legacy owner is unambiguous.
  return ownership(root, media) === 'same' ? root : session;
}
