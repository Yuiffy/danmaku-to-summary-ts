import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { QQStockMemory } from './QQStockMemory';

const request = { key: 'k', user: 'user-hash', scope: 'group' as const, targetId: 'room-secret', msgId: 'm', text: '预测一下', createdAt: Date.parse('2026-12-07T04:00:00Z') };

test('stores stock conclusions by hashed user and conversation scope', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-stock-memory-'));
  try {
    const memory = new QQStockMemory(root, 'app', () => request.createdAt);
    await memory.remember(request, ['hk00100'], '历史样本中位数约2%，仅供参考。');
    expect(await memory.recent(request)).toMatchObject([{ symbol: 'hk00100', answer: expect.stringContaining('中位数') }]);
    expect(await memory.recent({ ...request, user: 'other-user' })).toEqual([]);
    const saved = JSON.parse(await fs.readFile(path.join(root, 'data/runtime/qqbot/stock-memory/app.json'), 'utf8'));
    expect(saved[0].conversation).not.toContain('room-secret');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
