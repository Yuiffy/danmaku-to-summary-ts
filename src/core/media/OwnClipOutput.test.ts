import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isOwnClipSession, ownClipDirectory, resolveOwnClipOutput } from './OwnClipOutput';

const noon = '录制-25788785-20261212-143057-073.flv', night = '录制-25788785-20261212-200000-073.flv';
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-clips-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

it('separates same-day recordings, even with identical timestamps or no timestamp', () => {
  const names = [noon, night, noon.replace('073', '074'), 'a.mp4', 'b.mp4'];
  const dirs = names.map(media => resolveOwnClipOutput(root, media));
  expect(new Set(dirs).size).toBe(names.length);
  expect(path.basename(dirs[0])).toMatch(/^20261212-143057-/u);
  expect(dirs.every(dir => isOwnClipSession(path.basename(dir)))).toBe(true);
  expect(resolveOwnClipOutput(root, `D:\\archive\\${noon.toUpperCase()}`)).toBe(dirs[0]);
  expect(fs.readdirSync(root)).toEqual([]);
});

it('retains only a matching legacy owner and prefers a dedicated session on retry', () => {
  fs.writeFileSync(path.join(root, 'PLAN.json'), JSON.stringify({ source: { mediaPath: night } }));
  fs.writeFileSync(path.join(root, 'REVIEW_STATE.json'), JSON.stringify({ metadata: { source: { mediaPath: night } } }));
  expect(resolveOwnClipOutput(root, night)).toBe(root);
  expect(resolveOwnClipOutput(root, noon)).toBe(ownClipDirectory(root, noon));
  const progress = path.join(root, 'PLAN_PROGRESS.json');
  fs.writeFileSync(progress, JSON.stringify({ source: { media: noon } }));
  const session = ownClipDirectory(root, night);
  expect(resolveOwnClipOutput(root, night)).toBe(session);
  fs.writeFileSync(progress, '{');
  expect(resolveOwnClipOutput(root, night)).toBe(session);
  fs.mkdirSync(session);
  fs.writeFileSync(progress, JSON.stringify({ source: { media: night } }));
  expect(resolveOwnClipOutput(root, night)).toBe(session);
  const plan = path.join(session, 'PLAN.json');
  for (const contents of ['{', '{}', JSON.stringify({ source: { mediaPath: noon } })]) {
    fs.writeFileSync(plan, contents);
    expect(() => resolveOwnClipOutput(root, night)).toThrow('Conflicting clip source');
  }
});

it('does not fall back to a shared directory when a file blocks the session', () => {
  fs.writeFileSync(ownClipDirectory(root, noon), '');
  expect(() => resolveOwnClipOutput(root, noon)).toThrow('Unsafe clip directory');
});
