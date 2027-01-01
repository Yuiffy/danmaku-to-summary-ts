import * as path from 'node:path';
import { markedCommand } from './marked';

const key = 'a'.repeat(36);
test('explicit edit links accept distinct short IDs only and never complete a mark', async () => {
  const api = { ...fixture(), link: jest.fn(async () => ({ uploadAuthorized: false })) };
  await markedCommand(['--link', '1,2', '--to', '3'], api);
  await markedCommand(['--unlink', '1', '--to', '3'], api);
  expect(api.link.mock.calls).toEqual([[[1, 2], 3, false], [[1], 3, true]]);
  for (const ids of ['1,1', '2,3', '0', '1,', '01', '12.3', '-1']) {
    await expect(markedCommand(['--link', ids, '--to', '3'], api)).rejects.toThrow();
  }
  expect(api.link).toHaveBeenCalledTimes(2);
  expect(api.complete).not.toHaveBeenCalled();
});
function fixture() {
  return {
    snapshot: jest.fn(async () => [100, 3, 2, 22, 34].map(id => ({ id, key }))),
    item: jest.fn(async (id: number) => {
      if (id === 22) throw new Error('录播离线');
      return { id, title: '标题' + id, uploadAuthorized: false as const, eligible: id !== 2,
        ...(id === 100 && { sourceWindow: { start: 80.125, end: 90 } }),
        mark: id === 34 ? null : { key, stale: id === 3, markedAt: '2026-12-31', note: '保留反应' } };
    }),
    complete: jest.fn(async (id: number, version: string, preview: string) => ({ id, version, preview }))
  };
}
test('lists the entire snapshot in marking order without acting on notes or losing unavailable items', async () => {
  const api = fixture();
  expect(await markedCommand([], api)).toMatchObject({ total: 5, ready: 1, uploadAuthorized: false, items: [
    { id: 100, ready: true, sourceWindow: { start: 80.125, end: 90 }, note: '保留反应', prepare: 'npm run clips:style -- --mode 富素材精切 --id 100' },
    { id: 3, ready: false, reason: expect.stringMatching(/版本变化/u) },
    { id: 2, ready: false }, { id: 22, ready: false, reason: '录播离线' },
    { id: 34, ready: false, reason: expect.stringMatching(/撤销/u) }
  ] });
  expect(api.complete).not.toHaveBeenCalled();
});
test('a handoff rechecks the exact version, never clears the list and never submits a blocked item', async () => {
  const api = fixture();
  expect(await markedCommand(['--id', '100', '--key', key], api)).toMatchObject({ id: 100, ready: true, uploadAuthorized: false });
  for (const [id, version] of [['100', 'b'.repeat(36)], ['3', key], ['34', key], ['2', key], ['1.2', key]]) {
    await expect(markedCommand(['--complete', id, '--key', version, '--preview', 'cut.mp4'], api)).rejects.toThrow();
  }
  await expect(markedCommand(['--complete', '100', '--key', key, '--preview', 'cut.mp4', '--enqueue'], api)).rejects.toThrow();
  expect(api.complete).not.toHaveBeenCalled();
  await markedCommand(['--complete', '100', '--key', key, '--preview', 'cut.mp4'], api);
  expect(api.complete).toHaveBeenCalledTimes(1);
  expect(api.complete).toHaveBeenCalledWith(100, key, path.resolve('cut.mp4'));
  expect(api.snapshot).not.toHaveBeenCalled();
});
test('an ID removed and re-marked while enumerating is deferred to the next handoff', async () => {
  const api = fixture();
  api.snapshot.mockResolvedValueOnce([{ id: 100, key: 'b'.repeat(36) }]);
  expect(await markedCommand([], api)).toMatchObject({ ready: 0, items: [{ id: 100, ready: false, reason: expect.stringMatching(/更新/u) }] });
});
test('empty and invalid indexes never start operations', async () => {
  const api = fixture();
  api.snapshot.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 1, key }, { id: 1, key }]);
  expect(await markedCommand([], api)).toEqual({ total: 0, ready: 0, uploadAuthorized: false, items: [] });
  await expect(markedCommand([], api)).rejects.toThrow('编号无效');
  expect(api.item).not.toHaveBeenCalled();
});
