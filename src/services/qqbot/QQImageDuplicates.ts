import * as fs from 'fs/promises';
import * as path from 'path';
import type { QQImageResult } from './QQImagePolicy';

const HASH = /^[a-f0-9]{64}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export interface QQImageDuplicate {
  image: QQImageResult;
  createdAt: number;
  conversation: string;
}

function promptCore(prompt: string): string {
  const match = /<用户创作要求>([\s\S]*?)<\/用户创作要求>/u.exec(prompt);
  return (match?.[1] || prompt).normalize('NFKC').toLocaleLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '').slice(0, 2000);
}

export function qqImagePromptSimilarity(left: string, right: string): number {
  const a = promptCore(left), b = promptCore(right);
  if (a.length < 6 || b.length < 6) return 0;
  if (a === b) return 1;
  const grams = (value: string) => new Set(Array.from(value).map((_, index) => value.slice(index, index + 2)));
  const ag = grams(a), bg = grams(b);
  let intersection = 0;
  for (const gram of ag) if (bg.has(gram)) intersection++;
  return intersection / (ag.size + bg.size - intersection);
}

/** Read only completed local records. Missing source hashes keep old records compatible. */
export async function findQQImageDuplicates(root: string, appId: string, sources: readonly string[], prompt: string,
  now: number, lookbackMs = 30 * 86400000): Promise<QQImageDuplicate[]> {
  if (!sources.length || sources.some(hash => !HASH.test(hash))) return [];
  const directory = path.join(root, 'data/runtime/qqbot/records', appId);
  let dates: string[];
  try { dates = (await fs.readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory() && DATE.test(item.name)).map(item => item.name); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const sourceSet = new Set(sources);
  const result: QQImageDuplicate[] = [];
  for (const date of dates.sort().reverse().slice(0, 32)) {
    let files: string[];
    try { files = (await fs.readdir(path.join(directory, date))).filter(file => file.endsWith('.json')).slice(0, 5000); }
    catch { continue; }
    for (const file of files) {
      let record: any;
      try { record = JSON.parse(await fs.readFile(path.join(directory, date, file), 'utf8')); } catch { continue; }
      const image = record?.image;
      if (!image || !Array.isArray(image.sourceHashes) || image.sourceHashes.length !== sources.length ||
          !image.sourceHashes.every((hash: unknown) => typeof hash === 'string' && HASH.test(hash)) ||
          !image.sourceHashes.every((hash: string) => sourceSet.has(hash)) || typeof image.prompt !== 'string' ||
          qqImagePromptSimilarity(prompt, !image.prompt.includes('<用户创作要求>') && typeof record.question === 'string'
            ? record.question : image.prompt) < 0.72 || !Number.isSafeInteger(record.requestedAt) ||
          now - record.requestedAt > lookbackMs || record.requestedAt > now || typeof record.conversation !== 'string') continue;
      const key = typeof record.id === 'string' && HASH.test(record.id) ? record.id : '';
      const format = image.format === 'gif' ? 'gif' : 'png';
      if (!key) continue;
      const imageFile = path.join(directory, date, `${key}.${format}`);
      try { await fs.stat(imageFile); } catch { continue; }
      result.push({ createdAt: record.requestedAt, conversation: record.conversation,
        image: { file: imageFile, model: String(record.model || 'gpt-image-2.5-sunburst'), sha256: image.sha256,
          prompt: image.prompt, sourceHashes: image.sourceHashes, ...(image.format ? { format: image.format } : {}) } });
    }
  }
  return result.sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
}

export function qqImageDuplicateMessage(matches: readonly QQImageDuplicate[]): string {
  const days = matches.map(item => new Date(item.createdAt + 8 * 3600000).toISOString().slice(0, 10));
  return `这张参考图最近已经生成过${matches.length}张相近结果（${days.join('、')}），我先发一张历史结果，不重复消耗额度。如果仍要重新生成，请重新附图并带上原要求，回复“确认重生成：原要求”。`;
}
