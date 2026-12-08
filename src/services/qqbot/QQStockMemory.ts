import * as fs from 'fs/promises';
import * as path from 'path';
import { qqDigest, type QQRequest } from './QQPolicy';

export interface QQStockMemoryEntry {
  version: 1;
  symbol: string;
  user: string;
  conversation: string;
  at: number;
  question: string;
  answer: string;
  source: 'prior-qq-answer';
}

const MAX_ENTRIES = 40;
const MAX_TEXT = 300;

function bounded(value: string): string { return Array.from(value).slice(0, MAX_TEXT).join(''); }

/** Small, hashed-scope memory for stock follow-ups. Entries are hints and always require a fresh quote. */
export class QQStockMemory {
  constructor(private readonly root: string, private readonly appId: string, private readonly now = Date.now) {}

  private file(): string { return path.join(this.root, 'data/runtime/qqbot/stock-memory', `${this.appId}.json`); }
  private async read(): Promise<QQStockMemoryEntry[]> {
    try {
      const value = JSON.parse(await fs.readFile(this.file(), 'utf8'));
      return Array.isArray(value) ? value.filter(item => item && item.version === 1 && typeof item.symbol === 'string' && typeof item.user === 'string' && typeof item.conversation === 'string' && Number.isSafeInteger(item.at) && typeof item.question === 'string' && typeof item.answer === 'string').slice(-MAX_ENTRIES) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async recent(request: QQRequest): Promise<QQStockMemoryEntry[]> {
    const conversation = qqDigest(JSON.stringify([request.scope, request.targetId]));
    const entries = await this.read();
    return entries.filter(item => item.user === request.user && item.conversation === conversation && this.now() - item.at <= 7 * 86400000).slice(-5);
  }

  async remember(request: QQRequest, symbols: readonly string[], answer: string): Promise<void> {
    if (!symbols.length || !answer.trim()) return;
    const file = this.file(), entries = await this.read(), conversation = qqDigest(JSON.stringify([request.scope, request.targetId]));
    const next = entries.filter(item => !(item.user === request.user && item.conversation === conversation && symbols.includes(item.symbol)));
    for (const symbol of symbols.slice(0, 3)) next.push({ version: 1, symbol, user: request.user, conversation, at: this.now(), question: bounded(request.text), answer: bounded(answer), source: 'prior-qq-answer' });
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(next.slice(-MAX_ENTRIES)), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, file);
  }
}
