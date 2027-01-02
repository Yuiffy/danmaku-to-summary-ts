import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { createAdminServer } from './AdminServer';
import { AdminFeedback } from './AdminFeedback';
import type { OperatorCommand } from './AdminCommandPolicy';
import { digest } from './AdminFiles';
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

test('out-of-band edit receipts follow every original without rewriting upload status, marks or revision', async () => {
  const f = fixture(), { revision } = await f.detail(4);
  const { mark } = await f.save(4);
  const mediaPath = f.put('rich.mp4', 'revised');
  const metadataPath = f.put('export.json', JSON.stringify({ mode: 'cross_room_collab',
    source: { inputs: [f.metadata.source] }, output: { mediaPath } }));
  const edited: any = { id: 101, title: '合剪', status: 'review', mediaPath, metadataPath };
  const store = () => atomicJson(f.registry, { clips: { ...f.clips, 101: edited } });
  store();
  const bind = (originals: number[], remove = false, edited = 101) => request(f.app)
    .post('/precision-links').set(auth).send({ originals, edited, remove });
  await request(f.app).post('/precision-links').send({}).expect(403);
  await bind([4, 101]).expect(400);
  await bind([4, 4]).expect(400);
  await bind([4, 7], false, 3).expect(409);
  await bind([4, 99]).expect(404);
  await request(f.app).post('/precision-links').set(auth).send({ originals: [4], edited: 101, remove: false, bvid: 'BV1234567890' }).expect(400);
  const before = [f.registry, f.queue].map(file => fs.readFileSync(file));
  for (let i = 0; i < 2; i++) await bind([4, 7]).expect(200, { originals: [4, 7], edited: 101, uploadAuthorized: false });
  expect([f.registry, f.queue].map(file => fs.readFileSync(file))).toEqual(before);
  expect((await f.detail(4)).clip.precisionEdits).toEqual([{ id: 101, title: '合剪' }]);
  edited.status = 'uploaded';
  edited.uploadState = { bvid: 'not-a-bv', mediaPath };
  store();
  expect((await f.detail(7)).clip.precisionEdits[0].bvid).toBeUndefined();
  edited.uploadState.bvid = 'BV1234567890';
  store();
  const linked = [{ id: 101, title: '合剪', bvid: 'BV1234567890' }];
  expect(await f.detail(4)).toMatchObject({ revision, precision: { mark: { key: mark.key, stale: false } },
    clip: { status: 'review', precisionEdits: linked } });
  const rows = (await request(f.make()).get('/clips').set(auth).expect(200)).body.clips;
  expect(rows.find((c: any) => c.id === 7).precisionEdits).toEqual(linked);
  await bind([7], true).expect(200);
  expect((await f.detail(7)).clip.precisionEdits).toBeUndefined();
  expect((await f.detail(4)).clip.precisionEdits).toEqual(linked);
  edited.mediaPath = f.put('another.mp4', 'replacement');
  store();
  expect((await f.detail(4)).clip.precisionEdits).toBeUndefined();
  expect(f.run).not.toHaveBeenCalled();
});

test('only the exact delivered file links automatically after registration, and a different receipt cannot claim submission', async () => {
  const f = fixture(), { mark } = await f.save(7);
  const mediaPath = f.put('delivered.mp4', 'master');
  await request(f.app).post('/clips/7/precision-mark/complete').set(auth).send({ key: mark.key, preview: mediaPath }).expect(200);
  const other = f.put('similar.mp4', 'other');
  const record = { status: 'uploaded', title: '同标题', uploadState: { bvid: 'BV1234567890', mediaPath: other } };
  atomicJson(f.registry, { clips: { ...f.clips, 101: { ...record, id: 101, mediaPath }, 102: { ...record, id: 102, mediaPath: other } } });
  expect((await f.detail(7)).clip.precisionEdits).toEqual([{ id: 101, title: record.title }]);
  expect((await f.detail(8)).clip.precisionEdits).toBeUndefined();
});

function candidateFixture(reason = 'detail_generation_failed') {
  const f = fixture(), sourceSha256 = 'a'.repeat(64);
  const source = { mediaPath: f.put('recording.mp4', 'uncut recording'), xmlPath: f.put('chat.xml', '<i/>'),
    srtPath: f.put('recording.srt', '1\n00:00:10,500 --> 00:00:12,500\n原话\n\n2\n00:00:13,000 --> 00:00:16,000\n继续\n') };
  const subtitles = '1\n00:00:00,250 --> 00:00:02,250\n原话\n\n2\n00:00:02,750 --> 00:00:04,000\n继续\n';
  const srtPath = f.put('candidate.srt', subtitles), reviewPreview = { mediaPath: f.put('rough.mp4', 'rough') };
  const window = { index: 12345678, start: 10.25, end: 14.25, duration: 4 };
  const metadata = { mode: 'own_stream_fun_review', status: 'selection_rejected', uploadReady: false,
    source, window, reviewIndex: window.index, reviewPresentation: { title: '原片话题', sourceSha256 },
    selectionRejection: { reason, candidateIndex: 2, start: window.start, end: window.end, sourceSha256 },
    output: { metadataPath: f.metadataPath, mediaPath: null, srtPath, burnedSubtitles: false } };
  const clip = { ...f.clips[1], title: '待复核候选 2', start: '00:00:10', duration: '00:00:04',
    publicCopyPending: true, reviewIssues: ['selection_rejected:' + reason], reviewIndex: window.index,
    candidateIndex: String(window.index), mediaPath: '', sourceMediaPath: source.mediaPath,
    status: 'needs_review', pendingCut: false, pendingRebuild: false, srtPath, reviewPreview };
  const update = (record: object = {}, meta: object = {}) => {
    atomicJson(f.metadataPath, { ...metadata, ...meta });
    atomicJson(f.registry, { clips: { 1: { ...clip, ...record } } });
  };
  update();
  const complete = (key: string, preview: string) => request(f.app).post('/clips/1/precision-mark/complete').set(auth).send({ key, preview });
  return { ...f, source, metadata, update, complete, clip, srtPath, subtitles, reviewPreview };
}

test.each(['detail_generation_failed', 'editorial_deferred'])('marks and returns a separate preview for %s without rendering or approving', async reason => {
  const f = candidateFixture(reason);
  const files = [f.registry, f.queue, f.metadataPath, f.srtPath, f.source.mediaPath, f.source.srtPath, f.reviewPreview.mediaPath];
  const before = files.map(file => fs.readFileSync(file, 'utf8'));
  const sourceWindow = { start: 10.25, end: 14.25 };
  expect(await f.detail(1)).toMatchObject({ media: false, clip: { status: 'needs_review', issues: ['selection_rejected:' + reason] },
    precision: { eligible: true, sourceWindow, mark: null } });
  const { mark } = await f.save(1, '跳过无关段落');
  const item = (await f.get('/clips/1/precision-mark').expect(200)).body;
  expect(item).toMatchObject({ id: 1, title: '原片话题', sourceWindow, eligible: true, uploadAuthorized: false,
    mark: { key: mark.key, note: '跳过无关段落', stale: false } });
  expect(JSON.stringify(item)).not.toContain(f.source.mediaPath);
  expect((await f.get('/clips?precision=marked&status=needs_review').expect(200)).body.total).toBe(1);
  await f.action(1, 'feedback-publish').expect(409);
  await f.action(1, 'precision').expect(409);
  const alias = path.join(path.dirname(f.source.mediaPath), 'alias.mp4');
  fs.linkSync(f.source.mediaPath, alias);
  for (const original of [alias, f.source.mediaPath, f.reviewPreview.mediaPath, f.put('empty.mp4', '')]) {
    await f.complete(mark.key, original).expect(409);
  }
  await f.complete(mark.key, f.put('new.mp4', 'edited sample')).expect(200);
  expect(await f.detail(1)).toMatchObject({ media: false, clip: { status: 'needs_review' },
    precision: { sourceWindow, mark: null, preview: { available: true, stale: false } } });
  expect(files.map(file => fs.readFileSync(file, 'utf8'))).toEqual(before);
  expect(f.run).not.toHaveBeenCalled();
});

test('source mark checks the precise candidate, rejects missing or revised material and preserves stale marks', async () => {
  const f = candidateFixture(), { metadata: m } = f;
  const blocked = async () => {
    const { revision, precision } = await f.detail(1);
    expect(precision.eligible).toBe(false);
    await f.set(1, { marked: true, key: null, revision }).expect(409);
  };
  for (const change of [{ candidateIndex: '2' }, { status: 'queued' }, { pendingCut: true }, { pendingRebuild: true },
    { srtPath: m.source.srtPath }, { sourceMediaPath: f.mediaPath }, { candidateRevision: 1 }]) {
    f.update(change);
    await blocked();
  }
  for (const change of [{ status: 'rendering' }, { mode: 'local_review' }, { source: { ...f.source, mediaPath: '' } },
    { window: { ...m.window, end: 13, duration: 2.75 } }, { selectionRejection: { ...m.selectionRejection, sourceSha256: 'invalid' } },
    { output: { ...m.output, mediaPath: f.mediaPath } }, { renderedSubtitles: {} }, { candidateSubtitles: {} }]) {
    f.update({}, change);
    await blocked();
  }
  f.update();
  for (const invalid of ['', f.subtitles.replace('原话', '改词'), f.subtitles.replace('02,250', '02,450')]) {
    fs.writeFileSync(f.srtPath, invalid);
    await blocked();
  }
  fs.writeFileSync(f.srtPath, f.subtitles);
  const { mark } = await f.save(1);
  const preview = f.put('new.mp4', 'edited');
  fs.appendFileSync(f.source.xmlPath, '\n');
  expect((await f.detail(1)).precision.mark.stale).toBe(true);
  await f.complete(mark.key, preview).expect(409);
  fs.writeFileSync(f.source.mediaPath, '');
  expect((await f.detail(1)).precision).toMatchObject({ eligible: false, mark: { key: mark.key, stale: true } });
  await f.complete(mark.key, preview).expect(409);
  expect(f.run).not.toHaveBeenCalled();
});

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

async function deliveredFixture(hold = false) {
  const f = candidateFixture();
  const hashes: Record<string, string> = {};
  const put = (name: string, content: string) => { hashes[name] = digest(content); return f.put(name, content); };
  put('edit.json', JSON.stringify({ ordinaryId: 1 }));
  const edlPath = put('cut.edl.json', JSON.stringify({ source: f.source.mediaPath }));
  put('cut.verification.json', JSON.stringify({ fullDecode: 'passed', issues: [], duration: 1.5 }));
  const mediaPath = put('edit.mp4', 'full movie'), coverPath = put('edit.jpg', 'cover');
  const srtPath = put('edit.srt', '1\n00:00:00,000 --> 00:00:01,500\n精切字幕\n');
  const metadataPath = f.put('upload.json', '');
  const copy = { title: '【小岁】新版标题', description: '新版说明', coverText: '新封面', tags: ['直播切片'] };
  const data = { mode: 'local_review', roomId: '8', edlPath, source: f.source, copy, upload: { prefix: '【小岁】', roomId: '8' },
    window: { start: 10.25, end: 14.25 }, output: { mediaPath, metadataPath, coverPath, srtPath, burnedSubtitles: true } };
  atomicJson(metadataPath, data);
  f.put('SHA256SUMS.txt', Object.entries(hashes).map(([name, hash]) => hash + '  ' + name).join('\n'));
  const { mark } = await f.save(1);
  await f.complete(mark.key, mediaPath).expect(200);
  const detail = await f.detail(1), { delivery, preview } = detail.precision;
  const body = { revision: detail.revision, key: preview.key, stamp: delivery.stamp, reviewed: true,
    sourceKind: 'live_speech', publishApproved: true, action: 'precision-publish' };
  const store = new AdminClipStore(root, () => [path.dirname(mediaPath)]);
  const commands: OperatorCommand[] = [], onReview = jest.fn();
  const run = async (c: OperatorCommand) => {
    commands.push(c);
    if (c.action === 'register-edit') {
      atomicJson(metadataPath, { ...data, manualRevisionSource: { version: 1, kind: 'verified_editorial',
        video: hashes['edit.mp4'], subtitles: hashes['edit.srt'], cover: hashes['edit.jpg'] } });
      atomicJson(f.registry, { clips: { ...store.records(), 101: { ...copy, id: 101, status: 'review', roomId: '8',
        metadataPath, mediaPath, srtPath, coverPath } } });
    } else if (c.action === 'approve-review') {
      const title = c.args[c.args.indexOf('--title') + 1];
      const current = store.records();
      current[101].title = title;
      atomicJson(f.registry, { clips: current });
      atomicJson(metadataPath, { ...readJson(metadataPath), copy: { ...copy, title } });
      onReview();
    }
    return 0;
  };
  const jobs = new AdminJobs(path.join(root, 'job-receipts'), run);
  const check = jest.fn(async () => ({ status: hold ? 'covered' as const : 'original' as const, reason: '模拟核查', cached: false }));
  const feedback = new AdminFeedback(store, jobs, run, async () => { throw Error('must not replan'); }, undefined, true, { check });
  const app = createAdminServer({ configs: new AdminConfigStore(root), jobs, clips: store, feedback }, token);
  const post = (overrides = {}) => request(app).post('/clips/1/actions').set(auth).send({ ...body, ...overrides });
  return { ...f, post, detail, data, jobs, commands, check, store, stamp: delivery.stamp, coverPath,
    richMetadata: metadataPath, original: f.clip, onReview };
}

test('source-window review displays the delivered copy and only queues its registered HD edit', async () => {
  const f = await deliveredFixture();
  expect(f.detail.precision.delivery).toMatchObject({ ...f.data.copy, duration: 1.5, subtitles: expect.stringContaining('精切字幕') });
  expect(JSON.stringify(f.detail.precision)).not.toContain(root);
  await f.get('/clips/1/assets/precision-cover?v=' + f.stamp).expect(200);
  await f.get('/clips/1/assets/precision-cover?v=stale').expect(409);
  await f.get('/clips/1/assets/precision-preview?v=' + f.detail.precision.preview.key).set('Range', 'bytes=0-3').expect(206);
  expect(f.commands).toHaveLength(0);
  await f.post().expect(202);
  await f.jobs.flush();
  expect(f.jobs.latest('precision-publish', '1')).toMatchObject({ status: 'succeeded', plan: { clipId: '101' } });
  expect(f.commands.map(c => [c.action, c.target])).toEqual([['register-edit', '1'], ['approve-review', '101'], ['enqueue', '101']]);
  expect(f.commands[0].args.slice(-3)).toEqual(['--input', f.richMetadata, '--apply']);
  expect(f.commands[1].args).toContain('新版标题');
  expect(f.check).toHaveBeenCalledWith('101', expect.anything(), expect.anything(), expect.anything(), 'upload');
  expect(f.store.record('1')).toEqual(f.original);
  const clips = f.store.records();
  clips[101].status = 'uploaded';
  clips[101].uploadState = { bvid: 'BV1234567890', mediaPath: clips[101].mediaPath };
  atomicJson(f.registry, { clips });
  await f.post().expect(409);
  expect(f.commands).toHaveLength(3);
});

test('approval cannot substitute the original, stale preview, arbitrary file, changed copy or cover', async () => {
  const f = await deliveredFixture();
  await f.action(1, 'feedback-publish').expect(409);
  await f.action(1, 'enqueue').expect(409);
  for (const extra of [{ publishApproved: false }, { reviewed: false }, { sourceKind: 'unknown' }, { media: f.mediaPath }]) {
    await f.post(extra).expect(400);
  }
  for (const extra of [{ key: 'old' }, { revision: 'old' }, { stamp: 'old' }]) await f.post(extra).expect(409);
  atomicJson(f.richMetadata, { ...f.data, copy: { ...f.data.copy, title: '被替换' } });
  await f.post().expect(409);
  atomicJson(f.richMetadata, f.data);
  fs.writeFileSync(f.coverPath, 'other');
  await f.post().expect(409);
  expect(f.commands).toEqual([]);
});

test('changed mark or master aborts an original-ID handoff even after confirming', async () => {
  const f = await deliveredFixture();
  f.onReview.mockImplementation(() => fs.appendFileSync(f.data.output.mediaPath, 'changed'));
  const { mark } = await f.save(1);
  await f.post().expect(409);
  await f.set(1, { marked: false, key: mark.key }).expect(200);
  await f.post().expect(202);
  await f.jobs.flush();
  expect(f.jobs.latest('precision-publish', '1')?.status).toBe('failed');
  expect(f.commands.map(c => c.action)).toEqual(['register-edit', 'approve-review']);
});

test('a peer hold pauses submission, retry reuses registration without falling back', async () => {
  const f = await deliveredFixture(true);
  await f.post().expect(202);
  await f.jobs.flush();
  expect(f.jobs.latest('precision-publish', '1')?.status).toBe('failed');
  await f.post().expect(202);
  await f.jobs.flush();
  expect(f.check).toHaveBeenCalledTimes(2);
  expect(f.commands.map(c => c.action)).toEqual(['register-edit', 'approve-review', 'approve-review']);
});

test('while a different admin job holds the serial worker, a double click cannot create two approvals', async () => {
  const f = await deliveredFixture();
  let release!: (code: number) => void;
  const busy = new Promise<number>(resolve => { release = resolve; });
  f.jobs.submitOperation('review-test', '42', {}, async () => busy);
  try {
    await f.post().expect(202);
    await f.post().expect(409);
    expect(f.commands).toHaveLength(0);
    atomicJson(f.richMetadata, { ...f.data, copy: { ...f.data.copy, title: '等待期间被替换' } });
  } finally { release(0); }
  await f.jobs.flush();
  expect(f.jobs.latest('precision-publish', '1')?.status).toBe('failed');
  expect(f.commands).toHaveLength(0);
});
