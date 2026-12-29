import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClipDetail } from '../../core/admin/contracts';
import { AdminQwenCheck } from './AdminQwenCheck';
import { AdminJobs } from './AdminJobs';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-check-'));
  const jobs = new AdminJobs(dir, jest.fn());
  const detail = { category: 'clip', revision: 'a', source: { available: true, start: 90, end: 115 },
    evidence: {}, clip: { roomId: '25788785' },
    subtitles: '1\n00:00:00,000 --> 00:00:02,000\n看电视\n\n2\n00:00:02,000 --> 00:00:05,000\n真好\n\n3\n00:00:23,000 --> 00:00:25,000\n推荐' } as ClipDetail;
  const run = jest.fn().mockResolvedValue(['看信号，真好', '推荐！']);
  const service = new AdminQwenCheck(dir, { detail: () => detail, asset: () => 'registered.flv' }, jobs, run);
  return { service, run, jobs, detail, dir };
}

test('on demand only, scoped to source, retained separately and deduplicated', async () => {
  const { service, run, jobs, dir } = fixture();
  expect(service.view('1').rows).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  expect(() => service.start('1', 'old')).toThrow(/刷新/);
  service.start('1', 'a');
  expect(() => service.start('1', 'a')).toThrow(/正在处理/);
  await jobs.flush();
  expect(run).toHaveBeenCalledWith({ file: 'registered.flv', start: 90, duration: 25, roomId: '25788785', windows: [[0, 5], [23, 25]] });
  expect(service.view('1').rows?.map(r => r.different)).toEqual([true, false]);
  expect(() => service.view('../1')).toThrow();
  fs.rmSync(dir, { recursive: true });
});

test('discard changed revisions and partial responses', async () => {
  const { service, run, jobs, detail, dir } = fixture();
  run.mockResolvedValueOnce([]);
  service.start('1', 'a');
  await jobs.flush();
  expect(service.view('1').job?.status).toBe('failed');
  run.mockImplementationOnce(async () => { detail.revision = 'b'; return ['甲', '乙']; });
  service.start('1', 'a');
  await jobs.flush();
  expect(service.view('1').rows).toBeUndefined();
  expect(service.view('1').job?.status).toBe('failed');
  fs.rmSync(dir, { recursive: true });
});
