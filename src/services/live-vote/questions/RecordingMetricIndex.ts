import * as path from 'path';
import { setImmediate as yieldTurn } from 'timers/promises';
import { ftsFile, ftsRootsKey, ftsText, RecordingFtsConfig, RecordingKind, VERSION } from './RecordingFtsIndex';
import { openingSourceKey } from './RecordingOpenings';
import { mediaStart } from './RecordingMedia';

export interface CountRow { date: string; kind: RecordingKind; cues: number; counts: number[] }
interface Source { id: number; file: string; root: string; date: string; kind: RecordingKind; hash: string }
interface Database {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: (string | number)[]): unknown; all(...args: (string | number)[]): unknown[] };
  close(): void;
}

export async function readCounts(config: RecordingFtsConfig | undefined, room: string, roots: string[], botUid: string | undefined,
  from: string, to: string, kinds: string[], terms: string[], signal: AbortSignal) {
  const rows: CountRow[] = [];
  const unavailable = { rows, complete: false, available: false };
  signal.throwIfAborted();
  if (!config?.enabled) return unavailable;
  let db: Database | undefined;
  try {
    db = new (require('node:sqlite').DatabaseSync)(ftsFile(config), { readOnly: true }) as Database;
    db.exec('PRAGMA busy_timeout=500; BEGIN');
    const version = db.prepare('SELECT version FROM metadata').get() as { version: string };
    const state = db.prepare('SELECT roots_key,complete,updated_at FROM rooms WHERE room=?').get(room) as
      { roots_key: string; complete: number; updated_at: number };
    if (version?.version !== VERSION || state?.roots_key !== ftsRootsKey(roots, botUid)) return unavailable;
    const sources = db.prepare('SELECT id,file,root,date,kind,hash FROM sources WHERE room=? AND date BETWEEN ? AND ? ORDER BY date,id LIMIT 5001')
      .all(room, from, to) as Source[];
    const count = db.prepare('SELECT end_cue AS n FROM chunks WHERE source_id=? ORDER BY id DESC LIMIT 1');
    const page = db.prepare('SELECT c.id,f.body FROM chunks c JOIN recording_fts f ON f.rowid=c.id WHERE c.source_id=? AND c.id>? ORDER BY c.id LIMIT 128');
    // Search the same normalized representation stored by the writer. Trim only the
    // added boundary padding so substrings also match inside runs. Internal padding
    // preserves actual spaces and newline boundaries between cues remain intact.
    const needles = terms.map(term => ftsText(term).trim());
    const seen = new Set<string>();
    const deadline = Date.now() + 8000;
    let chars = 0, yielded = Date.now();
    const partial = { rows, available: true, complete: false };
    for (const source of sources.slice(0, 5000)) {
      if (!kinds.includes(source.kind) || /\.live\.srt$/iu.test(source.file)) continue;
      const start = mediaStart(path.basename(source.file), room);
      const part = /_(\d+)_fix(?:\.speaker)?\.srt$/iu.exec(source.file)?.[1] || /_DDTV5_(\d+)\.xml$/iu.exec(source.file)?.[1] || '1';
      const key = source.kind + ':' + (start ?? openingSourceKey(source)) + ':' + part;
      const copy = source.kind + ':' + source.date + ':' + source.hash;
      if (seen.has(key) || seen.has(copy)) continue;
      const n = (count.get(source.id) as { n: number } | undefined)?.n;
      if (!n) continue;
      seen.add(key); seen.add(copy);
      const counts = terms.map(() => 0);
      let cursor = 0;
      do {
        if (Date.now() - yielded >= 12) { await yieldTurn(); yielded = Date.now(); }
        signal.throwIfAborted();
        if (Date.now() >= deadline || chars > 128 * 1024 * 1024) return partial;
        if (!terms.length) break;
        const chunks = page.all(source.id, cursor) as { id: number; body: string }[];
        for (const chunk of chunks) {
          cursor = chunk.id;
          chars += chunk.body.length;
          const body = chunk.body;
          needles.forEach((term, i) => {
            let pos = 0;
            while ((pos = body.indexOf(term, pos)) !== -1) { counts[i]++; pos += term.length; }
          });
        }
        if (chunks.length < 128) break;
      } while (true);
      rows.push({ date: source.date, kind: source.kind, cues: n, counts });
    }
    return { rows, available: true, complete: sources.length <= 5000 && !!state.complete &&
      Date.now() - state.updated_at <= Math.max(600000, (config.pollIntervalMs || 120000) * 3) };
  } catch { signal.throwIfAborted(); return unavailable; }
  finally { db?.close(); }
}
