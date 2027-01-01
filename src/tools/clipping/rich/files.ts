import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { getProjectRoot } from '../../../core/config/ProjectPaths';

export const root = getProjectRoot();
export const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
export const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const digest: (file: string) => string = require('../../../scripts/clipping/source_snapshot').fileDigest;
export const put = (folder: string, name: string, value: unknown) =>
  fs.writeFileSync(
    path.join(folder, name),
    typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n',
    { flag: 'wx' }
  );
export const round = (n: number) => Math.round(n * 1000) / 1000;
export function inside(parent: string, file: string) {
  const rel = path.relative(parent, file);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// Local evidence and reports only. Refuse traversal through junctions, even into other task folders.
export function newFolder(dest: string, base = path.join(root, 'temp')) {
  const dir = path.resolve(dest);
  if (!inside(base, dir)) throw Error('请在指定目录内新建任务目录 ' + base);
  const resolved = path.resolve(base);
  for (let p = path.dirname(dir); ; p = path.dirname(p)) {
    if (fs.existsSync(p) && (fs.lstatSync(p).isSymbolicLink() || path.relative(p, fs.realpathSync.native(p)))) {
      throw Error('任务目录不能经过链接 ' + p);
    }
    if (!path.relative(p, resolved) && fs.existsSync(p)) break;
    if (inside(p, resolved) && fs.existsSync(p)) break;
    if (path.dirname(p) === p) throw Error('找不到任务目录');
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  return dir;
}

export function config() {
  return require('../../../scripts/config-loader').getConfig();
}

export function mediaTask(action: string, request: object) {
  try {
    const result = execFileSync(
      'python',
      ['-B', '-X', 'utf8', path.join(root, 'src/scripts/clipping/rich_media.py'), action],
      {
        input: JSON.stringify(request),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' },
        maxBuffer: 8 * 1024 * 1024
      }
    );
    return JSON.parse(result);
  } catch (error) {
    const message = String((error as { stderr?: string }).stderr || (error as Error).message);
    throw Error(action + ' ' + message.slice(-1000).trim());
  }
}
