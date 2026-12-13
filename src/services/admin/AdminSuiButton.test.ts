import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AdminSuiButton } from './AdminSuiButton';

test('persists source review fields on the task object saved to the queue', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sui-button-admin-'));
  const workspace = path.join(root, 'workspace'), source = path.join(workspace, 'source.mp4');
  fs.mkdirSync(workspace, { recursive: true }); fs.writeFileSync(source, 'source');
  fs.mkdirSync(path.join(root, 'data/runtime'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/runtime/sui_button_queue.json'), JSON.stringify({ version: 1, nextId: 2, tasks: [{
    id: 'sui-button-00001', status: 'awaiting_source_review', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    sourceUrl: 'https://www.bilibili.com/video/BV1test/', sourceVideoPath: source, sourceDuration: 10, label: '测试', requestOrigin: 'web'
  }] }));
  try {
    const service = new AdminSuiButton(root, workspace, path.join(root, 'output'));
    const detail = service.detail('sui-button-00001');
    service.updateSourceReview('sui-button-00001', { revision: detail.revision, start: 1, end: 4, note: '确认循环边界' });
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'data/runtime/sui_button_queue.json'), 'utf8')).tasks[0];
    expect(saved).toMatchObject({ status: 'cut_queued', candidateStart: 1, candidateEnd: 4, sourceReviewNote: '确认循环边界' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('records the button category and website text for a new web task', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sui-button-admin-add-'));
  try {
    fs.mkdirSync(path.join(root, 'data/runtime'), { recursive: true });
    const service = new AdminSuiButton(root, path.join(root, 'workspace'), path.join(root, 'output'));
    const task = service.add({ sourceUrl: 'https://b23.tv/UhXGXqJ', label: '好唐我好喜欢' });
    expect(task).toMatchObject({ category: 'suiShortVoice', buttonText: '好唐我好喜欢', remoteSubmissionStatus: 'not_submitted' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
