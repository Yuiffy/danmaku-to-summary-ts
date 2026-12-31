import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { createAdminServer } from './AdminServer';
import { AdminJobs } from './AdminJobs';
import { AdminClipStore } from './AdminClipStore';
import { AdminConfigStore } from './AdminConfigStore';
import { atomicJson, readJson } from './AdminFiles';

const token = 'a'.repeat(64), auth = { Authorization: 'Bearer ' + token };
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-edit-marks-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture() {
  const dir = path.join(root, 'media'), runtime = path.join(root, 'data/runtime');
  const registry = path.join(runtime, 'clip_upload_registry.json'), queue = path.join(runtime, 'clip_upload_queue.json');
  const marks = path.join(runtime, 'admin/precision-marks.json');
  fs.mkdirSync(dir);
  const put = (name: string, value: string) => { const file = path.join(dir, name); fs.writeFileSync(file, value); return file; };
  const srtPath = put('test.srt', '1\n00:00:00,000 --> 00:00:02,000\n示例\n');
  const mediaPath = put('ordinary.mp4', 'ordinary'), metadataPath = path.join(dir, 'clip.json');
  const metadata = { mode: 'own_stream_fun_review', style: 'ordinary', source: { mediaPath: put('recording.flv', 'rec'), srtPath },
    output: { mediaPath, srtPath, burnedSubtitles: true }, window: { start: 0, end: 2 } };
  atomicJson(metadataPath, metadata);
  const record = { title: '普通片', status: 'review', mediaPath, srtPath, metadataPath };
  const clips = Object.fromEntries(Array.from({ length: 42 }, (_, i) => [i + 1, { ...record, id: i + 1, roomId: i % 2 ? '9' : '8' }]));
  atomicJson(registry, { clips });
  atomicJson(queue, { jobs: [] });
  const run = jest.fn(async () => 0);
  const make = () => createAdminServer({ configs: new AdminConfigStore(root), clips: new AdminClipStore(root, () => [dir]),
    jobs: new AdminJobs(path.join(root, 'jobs'), run) }, token);
  const app = make(), get = (url: string) => request(app).get(url).set(auth);
  const detail = async (id: number) => (await get('/clips/' + id).expect(200)).body;
  const set = (id: number, body: object) => request(app).put('/clips/' + id + '/precision-mark').set(auth).send(body);
  const save = async (id: number, note = '') => (await set(id, { marked: true, key: null, note, revision: (await detail(id)).revision }).expect(200)).body;
  const action = (id: number, name: string) => request(app).post('/clips/' + id + '/actions').set(auth)
    .send({ action: name, publishApproved: true, note: '投' });
  return { get, detail, set, save, action, make, app, run, registry, queue, marks, put, mediaPath, metadataPath, metadata, clips };
}

test('ordinary marks survive a restart, filter before paging and never authorize, queue or change a clip', async () => {
  const f = fixture(), paths = [f.registry, f.queue, f.metadataPath, f.mediaPath];
  const original = paths.map(p => fs.readFileSync(p, 'utf8'));
  await request(f.app).put('/clips/1/precision-mark').send({ marked: true }).expect(403);
  const initial = await f.detail(1);
  expect(initial.precision).toMatchObject({ eligible: true, mark: null });
  const first = await f.save(1, '  保留末尾笑声  ');
  expect(first.mark).toMatchObject({ note: '保留末尾笑声', key: expect.any(String) });
  const second = await f.save(42);
  expect((await f.get('/precision-marks').expect(200)).body.items)
    .toEqual([{ id: 1, key: first.mark.key }, { id: 42, key: second.mark.key }]);
  expect((await f.detail(1)).revision).toBe(initial.revision);
  const list = (await request(f.make()).get('/clips?precision=marked').set(auth).expect(200)).body;
  expect(list.precisionIds).toEqual([1, 42]);
  expect(list.clips.map((c: any) => c.id)).toEqual([42, 1]);
  expect(list.clips[0]).toMatchObject({ precisionMarked: true, status: 'review' });
  expect((await f.get('/clips?precision=marked&room=8&status=review&search=' + encodeURIComponent('普通')).expect(200)).body)
    .toMatchObject({ total: 1, precisionIds: [1, 42] });
  expect((await f.get('/clips?precision=unmarked').expect(200)).body.total).toBe(40);
  expect((await f.get('/clips?precision=marked&page=2').expect(200)).body.clips).toEqual([]);
  const item = (await f.get('/clips/1/precision-mark').expect(200)).body;
  expect(item).toMatchObject({ id: 1, title: '普通片', eligible: true, mark: { key: first.mark.key }, uploadAuthorized: false });
  expect(JSON.stringify(item)).not.toContain('ordinary.mp4');
  expect(paths.map(p => fs.readFileSync(p, 'utf8'))).toEqual(original);
  expect(f.run).not.toHaveBeenCalled();
  expect((await f.get('/jobs').expect(200)).body.jobs).toEqual([]);
});

test('mark revision and key reject stale tabs, protect pending edits, and allow intentional unmarking', async () => {
  const f = fixture(), { revision } = await f.detail(2);
  await f.set(2, { marked: true, key: null, revision: 'stale' }).expect(409);
  await f.set(2, { marked: true, key: null, revision, note: 'x'.repeat(501) }).expect(400);
  await f.set(2, { marked: 'false', key: null, revision }).expect(400);
  await f.set(2, { marked: true, key: null, revision, publishApproved: true }).expect(400);
  const first = await f.save(2);
  await f.set(2, { marked: true, key: null, revision }).expect(409);
  const second = (await f.set(2, { marked: true, key: first.mark.key, revision, note: '保留原声' }).expect(200)).body;
  expect(second.mark.key).not.toBe(first.mark.key);
  await f.set(2, { marked: false, key: first.mark.key }).expect(409);
  for (const name of ['enqueue', 'feedback-publish', 'precision', 'exclude']) await f.action(2, name).expect(409);
  expect(f.run).not.toHaveBeenCalled();
  fs.appendFileSync(f.mediaPath, 'changed cut');
  expect((await f.detail(2)).precision).toMatchObject({ mark: { stale: true }, eligible: true });
  await f.set(2, { marked: true, key: second.mark.key, revision }).expect(409);
  const current = (await f.detail(2)).revision;
  const renewed = (await f.set(2, { marked: true, key: second.mark.key, revision: current, note: '新版本' }).expect(200)).body;
  expect(renewed.mark.stale).toBe(false);
  await f.set(2, { marked: false, key: renewed.mark.key }).expect(200);
  expect((await f.detail(2)).precision.mark).toBeNull();
  expect((await f.get('/clips').expect(200)).body.precisionIds).toEqual([]);
  await request(f.app).post('/clips/2/actions').set(auth).send({ action: 'enqueue', note: '投', publishApproved: true, revision: current }).expect(202);
});

test('pending, in-flight or unsupported artifacts cannot join the ordinary edit list', async () => {
  const f = fixture();
  await f.set(0, { marked: true, key: null }).expect(400);
  await f.set(100, { marked: true, key: null, revision: 'x' }).expect(404);
  for (const change of [{ pendingCut: true }, { pendingRebuild: true }, { status: 'queued' }, { status: 'uploading' }]) {
    atomicJson(f.registry, { clips: { 1: { ...f.clips[1], ...change } } });
    expect((await f.detail(1)).precision.eligible).toBe(false);
    await f.set(1, { marked: true, key: null, revision: (await f.detail(1)).revision }).expect(409);
  }
  atomicJson(f.registry, { clips: f.clips });
  atomicJson(f.queue, { jobs: [{ status: 'pending', clipIds: [1] }] });
  await f.set(1, { marked: true, key: null, revision: (await f.detail(1)).revision }).expect(409);
  atomicJson(f.queue, { jobs: [] });
  for (const change of [{ type: 'stream_game_submission' }, { mode: 'cross_room_collab' },
    { style: 'highlight_first' }, { localEdit: true }, { style: 'precision' }, { source: {} }]) {
    atomicJson(f.metadataPath, { ...f.metadata, ...change });
    expect((await f.detail(1)).precision.eligible).toBe(false);
    await f.set(1, { marked: true, key: null, revision: (await f.detail(1)).revision }).expect(409);
  }
  expect(fs.existsSync(f.marks)).toBe(false);
});

test('a Web mark cannot be stored on behalf of another registry ID or while work is active', async () => {
  const f = fixture(), revision = (await f.detail(1)).revision;
  let finish!: (value: number) => void;
  const gate = new Promise<number>(resolve => { finish = resolve; });
  f.run.mockReturnValueOnce(gate);
  try {
    await request(f.app).post('/clips/1/actions').set(auth).send({ action: 'cut', note: '确认', revision }).expect(202);
    await f.set(1, { marked: true, key: null, revision }).expect(409);
    expect((await f.detail(2)).precision.eligible).toBe(true);
  } finally { finish(0); }
  atomicJson(f.registry, { clips: { 1: f.clips[2] } });
  await f.set(1, { marked: true, key: null, revision }).expect(409);
  expect(fs.existsSync(f.marks)).toBe(false);
});

test('only the exact current mark and a separate local preview can complete a Codex handoff', async () => {
  const f = fixture(), { mark } = await f.save(1);
  await f.save(2);
  const complete = (key: string, preview: string) => request(f.app).post('/clips/1/precision-mark/complete').set(auth).send({ key, preview });
  await complete('old', f.mediaPath).expect(409);
  await complete(mark.key, f.mediaPath).expect(409);
  const preview = f.put('independent.mp4', 'independent preview');
  await complete(mark.key, preview).expect(200);
  expect((await f.get('/clips?precision=marked').expect(200)).body.precisionIds).toEqual([2]);
  const done = (await f.get('/clips?precision=preview').expect(200)).body;
  expect(done.total).toBe(1);
  expect(done.clips[0]).toMatchObject({ id: 1, precisionPreview: true });
  const after = (await f.detail(1)).precision;
  expect(after.preview).toMatchObject({ available: true, stale: false });
  expect(JSON.stringify(after)).not.toContain('independent.mp4');
  const url = '/clips/1/assets/precision-preview?v=' + after.preview.key;
  await request(f.app).get(url).expect(403);
  await f.get('/clips/1/assets/precision-preview?v=other').expect(409);
  await f.get('/clips/2/assets/precision-preview?v=' + after.preview.key).expect(404);
  const sample = await f.get(url).set('Range', 'bytes=0-3').expect(206);
  expect(sample.body.toString()).toBe('inde');
  expect((await f.get('/clips/1/assets/media').expect(200)).body.toString()).toBe('ordinary');
  expect((await f.detail(1)).clip.status).toBe('review');
  const next = await f.save(1);
  await complete(mark.key, preview).expect(409);
  fs.appendFileSync(f.mediaPath, 'version change');
  await complete(next.mark.key, preview).expect(409);
  expect((await f.detail(1)).precision.mark.key).toBe(next.mark.key);
  expect((await f.detail(1)).precision.preview.stale).toBe(true);
  fs.appendFileSync(preview, 'changed');
  await f.get(url).expect(409);
  expect((await f.detail(1)).precision.preview.available).toBe(false);
  expect(f.run).not.toHaveBeenCalled();
});

test('invalid mark files cannot be silently reset by a subsequent save', async () => {
  const f = fixture(), { revision } = await f.detail(1);
  atomicJson(f.marks, { version: 999, marks: {} });
  await f.set(1, { marked: true, key: null, revision }).expect(503);
  expect(readJson(f.marks).version).toBe(999);
});
