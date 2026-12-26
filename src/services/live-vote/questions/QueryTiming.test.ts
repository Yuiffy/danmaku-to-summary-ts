import { queryMessage, recordingProgress } from './QueryTiming';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

it('awaits a long-query announcement before IO and never repeats it during replanning', async () => {
  const events: string[] = [];
  const read = recordingProgress(new AbortController().signal, async notice => {
    await Promise.resolve();
    events.push(queryMessage(notice));
  });
  await read('录播时长', 20, async () => events.push('read'));
  await read('历史录播', 25, async () => events.push('review'));
  expect(events).toEqual(['正在查询录播时长，可能还需20秒。', 'read', 'review']);
  expect(jest.getTimerCount()).toBe(0);
});

it('keeps ordinary reads silent, including after they have settled', async () => {
  const notify = jest.fn();
  const read = recordingProgress(new AbortController().signal, notify);
  await read('历史录播', undefined, async () => 'done');
  await expect(read('直播日历', undefined, async () => { throw new Error('failed'); })).rejects.toThrow('failed');
  await jest.advanceTimersByTimeAsync(60_000);
  expect(notify).not.toHaveBeenCalled();
});

it('reports an unexpectedly slow read once and joins the receipt before returning', async () => {
  let finish!: () => void;
  const notify = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const read = recordingProgress(new AbortController().signal, notify);
  const done = jest.fn();
  const result = read('弹幕统计', undefined, () => new Promise(resolve => setTimeout(resolve, 9_000))).then(done);
  await jest.advanceTimersByTimeAsync(7_999);
  expect(notify).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1_001);
  expect(notify).toHaveBeenCalledWith({ topic: '弹幕统计', seconds: 15 });
  expect(done).not.toHaveBeenCalled();
  finish();
  await result;
  await read('历史录播', 25, async () => undefined);
  expect(notify).toHaveBeenCalledTimes(1);
});

it('propagates an uncertain progress receipt instead of publishing a second reply', async () => {
  const read = recordingProgress(new AbortController().signal, async () => { throw new Error('unknown receipt'); });
  const result = read('字幕统计', undefined, () => new Promise(resolve => setTimeout(resolve, 10_000)));
  const check = expect(result).rejects.toThrow('unknown receipt');
  await jest.advanceTimersByTimeAsync(10_000);
  await check;
});

it('suppresses stale notices and rechecks cancellation after an awaited send', async () => {
  const cancelled = new AbortController(), notify = jest.fn();
  const read = recordingProgress(cancelled.signal, notify);
  const result = read('录播时长', undefined, () => new Promise(resolve => setTimeout(resolve, 10_000)));
  const check = expect(result).rejects.toThrow();
  cancelled.abort();
  await jest.advanceTimersByTimeAsync(10_000);
  await check;
  expect(notify).not.toHaveBeenCalled();
  const controller = new AbortController(), scan = jest.fn();
  await expect(recordingProgress(controller.signal, async () => controller.abort())('录播统计', 20, scan)).rejects.toThrow();
  expect(scan).not.toHaveBeenCalled();
});

it('keeps the actual dates on a 40-character channel and prioritizes the estimate in smaller rooms', () => {
  const notice = { topic: '录播时长', seconds: 20, dates: ['2025-01-01', '2026-12-26'] } as const;
  expect(queryMessage(notice, 40)).toBe('正在查询2025-01-01至2026-12-26的录播时长，可能还需20秒。');
  expect(queryMessage(notice, 20)).toBe('正在查询录播时长，可能还需20秒。');
  expect(queryMessage(notice, 10)).toBe('查询中，约20秒');
  expect(queryMessage({ ...notice, dates: ['私有内容', '2026-12-26'] })).not.toContain('私有内容');
});
