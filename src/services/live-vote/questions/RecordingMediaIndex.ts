import * as fs from 'fs/promises';
import * as path from 'path';

export const MEDIA_INDEX_VERSION = 1;
const maxBytes = 16 * 1024 * 1024;

export function mediaIndexFile(directory: string, room: string) {
  if (!/^[1-9]\d*$/u.test(room)) throw new Error('Invalid media index room');
  return path.join(directory, 'media-durations', room + '.json');
}

/** A hint for reading known headers, never an inventory. Missing or corrupt hints are safe to ignore. */
export async function loadMediaIndex(directory: string | undefined, room: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!directory) return;
  const file = mediaIndexFile(directory, room);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) return;
    const data = JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal }));
    if (data?.version !== MEDIA_INDEX_VERSION || data.room !== room ||
        !Array.isArray(data.entries) || data.entries.length > 80000) return;
    const values = new Map<string, number>();
    for (const row of data.entries) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !/^[a-f0-9]{64}$/u.test(row[0]) ||
          !Number.isFinite(row[1]) || row[1] <= 0 || row[1] > 86400 || values.has(row[0])) return;
      values.set(row[0], row[1]);
    }
    return values;
  } catch { signal.throwIfAborted(); return; }
}
