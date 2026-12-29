import * as fs from 'fs';
import * as path from 'path';
import { day } from '../itinerary/policy';
import type { Event } from './policy';

export const defaultFile = 'data/runtime/streamer-memory.sqlite';
interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number };
    all(...args: unknown[]): Record<string, unknown>[];
  };
  close(): void;
}
function open(file: string, readOnly: boolean): Database {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file, { readOnly });
}

export function reserve(file: string, key: string, source: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = open(file, false);
  try {
    db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, source TEXT, status TEXT, usage TEXT);' +
      'CREATE TABLE IF NOT EXISTS current_revision (source TEXT PRIMARY KEY, key TEXT);' +
      'CREATE TABLE IF NOT EXISTS events (revision TEXT, room TEXT, file TEXT, digest TEXT, at INTEGER, date TEXT, target TEXT, body TEXT);' +
      'CREATE INDEX IF NOT EXISTS room_time ON events(room,at DESC); CREATE INDEX IF NOT EXISTS revisions ON current_revision(key);' +
      'BEGIN IMMEDIATE');
    const inserted = db.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?,'outcome_unknown',NULL)").run(key, source);
    // Only the latest requested revision may be served, even if an older model call finishes last.
    db.prepare('INSERT OR REPLACE INTO current_revision VALUES(?,?)').run(source, key);
    db.exec('COMMIT');
    return !!inserted.changes;
  } finally { db.close(); }
}

export function commit(file: string, key: string, status: string, usage: unknown,
  session?: { room: string; srt: string; digest: string; events: Event[] }) {
  const db = open(file, false);
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    db.prepare('UPDATE receipts SET status=?, usage=? WHERE key=?').run(status, JSON.stringify(usage ?? null), key);
    if (session) {
      const add = db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?)');
      for (const event of session.events) add.run(key, session.room, session.srt, session.digest, event.at,
        day(event.at), event.targetDay, JSON.stringify(event));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

interface Query {
  room: string; roots: string[]; at: number; date: string | null; question: string;
}
const interests: Record<string, RegExp> = {
  game: /玩|游戏|通关|打到/u, anime: /动画|动漫|番|集/u, movie: /电影|影片/u,
  series: /剧|集/u, food: /吃|喝|外卖/u, product: /买|购物/u, recommendation: /安利|推荐/u,
  program: /节目|播|预告|安排/u, collaboration: /联动|连麦|安排/u
};

// Return only projected public clues. Local filenames, raw quotes and receipts stay private.
export function recall(file: string, q: Query) {
  if (!fs.existsSync(file)) return [];
  const db = open(file, true);
  try {
    const today = day(q.at);
    const rows = db.prepare('SELECT file,body,date FROM events JOIN current_revision ON revision=key WHERE room=? AND at<=? AND ' +
      "(target='' AND (? IS NULL OR date=?) OR target>=? AND (? IS NULL OR target=?)) ORDER BY at DESC LIMIT 2048")
      .all(q.room, q.at, q.date, q.date, today, q.date, q.date);
    const seen = new Set<string>();
    const results = [];
    for (const row of rows) {
      if (!q.roots.some(root => {
        const relative = path.relative(root, String(row.file));
        return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
      })) continue;
      const e: Event = JSON.parse(String(row.body));
      const { category, entity, action, progress, targetDay, offset } = e;
      const key = JSON.stringify([category, entity, targetDay]);
      if (seen.has(key)) continue;
      if (targetDay && action === 'tentative') {
        // A tentative plan can be superseded by a later confirmed cancellation.
        if (seen.has(key + '?')) continue;
        seen.add(key + '?');
      } else {
        seen.add(key);
      }
      if (action === 'cancelled') continue;
      const score = (q.question.includes(entity) ? 4 : 0) + (interests[category].test(q.question) ? 2 : 0);
      results.push({ score, date: String(row.date), offset, category, entity, action, progress, targetDay });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, 12).map(({ score, ...event }) => {
      void score;
      return event;
    });
  } finally { db.close(); }
}
