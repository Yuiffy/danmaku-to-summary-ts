import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { confirmedEdit, TitlePair } from './titleMemory';
export { titleTaste, titleHints, titleBrief, newcomerCheck } from './titleMemory';

/** One read per selection run or on-demand Web request. Never write back or load source media. */
export async function readTitlePairs(runtime: string): Promise<TitlePair[]> {
  try {
    const directory = path.join(runtime, 'admin/title-choices');
    const names = (await fs.readdir(directory)).filter(name => /^[1-9]\d{0,8}\.json$/u.test(name))
      .sort((a,b) => parseInt(b, 10) - parseInt(a, 10)).slice(0, 2000);
    if (!names.length) return [];
    const records = JSON.parse(await fs.readFile(path.join(runtime, 'clip_upload_registry.json'), 'utf8')).clips;
    const pairs: TitlePair[] = [];
    for (const name of names) {
      const id = name.slice(0,-5), row = records[id];
      if (row?.roomId !== '25788785' || row.id !== Number(id) || row.status !== 'uploaded') continue;
      try {
        const saved = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
        const pair = confirmedEdit(row, saved.sets);
        if (pair) pairs.push(pair);
      } catch { /* An incomplete optional history file must never block selection. */ }
    }
    return pairs;
  } catch { return []; }
}
