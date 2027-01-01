import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProjectRoot } from '../../core/config/ProjectPaths';
import type { PrecisionHandoff } from '../../core/admin/contracts';

const help = [
  'npm run clips:marked                                        列出全部待精切普通片和候选',
  'npm run clips:marked -- --id 123 --key <标记版本>             核对单条标记',
  'npm run clips:marked -- --complete 123 --key <标记版本> --preview <独立样片.mp4>',
  'npm run clips:marked -- --link 123,124 --to 456             为已登记精切关联原片，用 --unlink 撤销手工关联',
  '仅在手工制作和复核样片后逐条完成。清单不会启动剪辑、投稿或替换原版。'
].join('\n');

type Snapshot = { id: number; key: string }[];
export interface MarkApi {
  snapshot(): Promise<Snapshot>;
  item(id: number): Promise<PrecisionHandoff>;
  complete(id: number, key: string, preview: string): Promise<unknown>;
  link?(originals: number[], edited: number, remove: boolean): Promise<unknown>;
}

/** Use the same local writer as the workspace. Never send the management credential to a redirect. */
function localAdmin(): MarkApi {
  const port = Number(process.env.ADMIN_PORT || 15127);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('管理服务端口无效');
  const file = process.env.ADMIN_TOKEN_FILE || path.join(getProjectRoot(), 'data/runtime/admin/access-token');
  const token = fs.readFileSync(file, 'utf8').trim();
  if (token.length < 32) throw new Error('请先启动本机管理服务');
  async function call<T>(endpoint: string, body?: object): Promise<T> {
    const response = await fetch('http://127.0.0.1:' + port + endpoint, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000), redirect: 'error'
    });
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请核对本机管理服务是否已更新');
    const data = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(data.error || '无法核对本机精切清单');
    return data;
  }
  return {
    snapshot: async () => (await call<{ items: Snapshot }>('/precision-marks')).items,
    link: (originals, edited, remove) => call('/precision-links', { originals, edited, remove }),
    item: id => call<PrecisionHandoff>('/clips/' + id + '/precision-mark'),
    complete: (id, key, preview) => call('/clips/' + id + '/precision-mark/complete', { key, preview })
  };
}

const validId = (id: number) => Number.isSafeInteger(id) && id > 0 && id < 1e9;

async function inspect(api: MarkApi, id: number, key: string) {
  const item = await api.item(id);
  if (item.id !== id || item.uploadAuthorized !== false || !item.mark || key !== item.mark.key) {
    throw new Error('标记已撤销或更新，请重新核对清单');
  }
  const ready = item.eligible === true && item.mark.stale === false;
  return { id, key: item.mark.key, title: item.title, note: item.mark.note, markedAt: item.mark.markedAt, ready,
    ...(item.sourceWindow && { sourceWindow: item.sourceWindow }),
    prepare: ready ? 'npm run clips:style -- --mode 富素材精切 --id ' + id : undefined,
    reason: ready ? undefined : item.mark.stale ? '版本变化，请在 Web 重新确认精切标记' : item.reason || '暂不能精切' };
}

export async function markedCommand(args: string[], adapter?: MarkApi) {
  if (args.length === 1 && args[0] === '--help') return help;
  if (!args.length) {
    const api = adapter || localAdmin();
    const snapshot = await api.snapshot();
    if (!Array.isArray(snapshot) || !snapshot.every(m => validId(m?.id) && /^[a-f0-9-]{36}$/u.test(m.key))
      || new Set(snapshot.map(m => m.id)).size !== snapshot.length) throw new Error('精切清单编号无效');
    const items = [];
    for (const { id, key } of snapshot) {
      try { items.push(await inspect(api, id, key)); }
      catch (error) { items.push({ id, ready: false, reason: (error as Error).message }); }
    }
    return { total: items.length, ready: items.filter(item => item.ready).length, uploadAuthorized: false, items };
  }
  const [action, raw, flag, key, previewFlag, preview] = args;
  if (action === '--link' || action === '--unlink') {
    if (args.length !== 4 || flag !== '--to' || !/^[1-9]\d{0,8}(,[1-9]\d{0,8})*$/u.test(raw)
      || !/^[1-9]\d{0,8}$/u.test(key)) throw new Error(help);
    const ids = raw.split(',').map(Number);
    if (ids.length > 100 || ids.includes(Number(key)) || ids.length !== new Set(ids).size) throw new Error(help);
    const api = adapter || localAdmin();
    if (!api.link) throw new Error('此工作台不支持关联精切');
    return api.link(ids, Number(key), action === '--unlink');
  }
  if (!/^[1-9]\d{0,8}$/u.test(raw) || flag !== '--key' || !/^[a-f0-9-]{36}$/u.test(key)
    || !(action === '--id' && args.length === 4 || action === '--complete' && args.length === 6 && previewFlag === '--preview' && preview?.trim())) {
    throw new Error(help);
  }
  const api = adapter || localAdmin(), id = Number(raw);
  const current = await inspect(api, id, key);
  if (!current.ready) throw new Error(current.reason);
  if (action === '--id') return { ...current, uploadAuthorized: false };
  return api.complete(id, key, path.resolve(preview));
}

if (require.main === module) markedCommand(process.argv.slice(2)).then(value => {
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}).catch(error => { console.error(error.message); process.exitCode = 1; });
