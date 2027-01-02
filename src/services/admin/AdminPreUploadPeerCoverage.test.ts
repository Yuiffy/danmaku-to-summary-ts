import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AdminClipStore } from './AdminClipStore';
import { atomicJson } from './AdminFiles';
import { AdminPreUploadPeerCoverage } from './AdminPreUploadPeerCoverage';

const roots: string[] = [];
function fixture(api: any, now: number | (() => number) = 1_800_000_000_000,
  host = { roomId: '25788785', streamerName: '小岁', registry: {} }, filename = 'source.mp4') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-upload-peer-')); roots.push(root);
  const assets = path.join(root, 'recordings'); fs.mkdirSync(assets);
  const media = path.join(assets, filename), srt = path.join(assets, 'source.srt'), metadataPath = path.join(assets, 'clip.json');
  fs.writeFileSync(media, 'media');
  fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:01,000\n起因突然出现\n\n2\n00:00:01,000 --> 00:00:02,000\n事情继续发展\n\n3\n00:00:02,000 --> 00:00:03,000\n结果完成收尾\n');
  atomicJson(metadataPath, { source: { mediaPath: media, srtPath: srt }, window: { start: 0, end: 3 }, output: { mediaPath: media, srtPath: srt } });
  atomicJson(path.join(root, 'data/runtime/clip_upload_registry.json'), { clips: {
    '3354': { id: 3354, title: '小岁起因发展结果', description: '完整事件', status: 'review', roomId: host.roomId, streamerName: host.streamerName,
      mediaPath: media, sourceMediaPath: media, sourceSrtPath: srt, metadataPath, reviewPending: false }
  } });
  const clips = new AdminClipStore(root, () => [assets]);
  const config = { clipCuration: { enabled: true, maxSearchResults: 5, maxSearchQueries: 4, supportActions: ['like', 'favorite', 'repost'], maxSupportPerDay: 10, supportIntervalSeconds: 30 },
    bilibili: { cookie: 'SESSDATA=x; bili_jct=y; DedeUserID=99' }, ai: { streamerRegistry: host.registry } };
  const gate = new AdminPreUploadPeerCoverage(root, clips, () => config, async (_prompt) => {
    const resultsLine = _prompt.split('\n').find(line => line.startsWith('RESULTS '));
    let rows: any[] = [];
    try { rows = resultsLine ? JSON.parse(resultsLine.slice('RESULTS '.length)) : []; } catch { rows = []; }
    return JSON.stringify({ items: rows.map(row => ({ bvid: row.bvid, relevant: true, score: 90, reason: '测试候选，继续字幕核验' })) });
  }, { apiFactory: () => api, now: typeof now === 'function' ? now : () => now });
  return { root, clips, gate, config, detail: clips.detail('3354') };
}
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function apiWithSearch(result: any[] = []) {
  return { accountId: jest.fn(async () => '99'), search: jest.fn(async () => result), read: jest.fn(), has: jest.fn(async () => false),
    act: jest.fn(async () => ({ ok: true })), defaultFolder: jest.fn(async () => '1') };
}

it('checks the bound montage transcript instead of hours of deleted source dialogue', async () => {
  const api = apiWithSearch(), f = fixture(api);
  const record = f.clips.record('3354'), m = f.clips.metadata(record);
  const srt = m.output.srtPath, original = path.join(path.dirname(srt), 'full.srt');
  fs.writeFileSync(original, '1\n01:00:00,000 --> 01:00:01,000\n' + '删除的内容'.repeat(16000));
  m.source.srtPath = original;
  m.mode = 'local_review';
  m.window = { start: 1200, end: 13000, duration: 3 };
  Object.assign(m.output, { duration: 3, srtSegmentCount: 3, burnedSubtitles: true });
  m.manualRevisionSource = { version: 1, kind: 'verified_editorial',
    subtitles: require('node:crypto').createHash('sha256').update(fs.readFileSync(srt)).digest('hex') };
  atomicJson(record.metadataPath, m);
  const check = () => f.gate.check('3354', f.clips.detail('3354'), jest.fn(), jest.fn());
  expect((await check()).status).toBe('original');
  expect(api.search).toHaveBeenCalledTimes(1);
  m.output.srtSegmentCount = 4;
  atomicJson(record.metadataPath, m);
  await expect(check()).rejects.toThrow(/条数/u);
  fs.appendFileSync(srt, 'edited');
  await expect(check()).rejects.toThrow(/已变更/u);
});

it('checks the entire composed transcript for a collab with no single source recording', async () => {
  const api = apiWithSearch(), f = fixture(api);
  const record = f.clips.record('3354'), m = f.clips.metadata(record);
  const sha256 = require('node:crypto').createHash('sha256').update(fs.readFileSync(m.output.srtPath)).digest('hex');
  atomicJson(record.metadataPath, { ...m, source: { multiSource: true }, mode: 'cross_room_collab', type: 'cross_room_collab',
    duration: 3, window: undefined, collab: { sha256: { srt: sha256 }, burnedSubtitles: { path: m.output.srtPath, sha256, mode: 'burned' } } });
  const registry = path.join(f.root, 'data/runtime/clip_upload_registry.json');
  atomicJson(registry, { clips: { '3354': { ...record, sourceMediaPath: '', sourceSrtPath: '' } } });
  const detail = f.clips.detail('3354');
  expect(detail.mediaSubtitles).toBe(false);
  expect((await f.gate.check('3354', detail, jest.fn(), jest.fn())).status).toBe('original');
  expect(api.search).toHaveBeenCalledTimes(1);
  fs.appendFileSync(m.output.srtPath, '改动');
  await expect(f.gate.check('3354', detail, jest.fn(), jest.fn())).rejects.toThrow(/已变更/u);
});

it('uses the persistent original cache without searching again', async () => {
  const api = apiWithSearch();
  const f = fixture(api);
  const first = await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  const second = await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  expect(first.status).toBe('original');
  expect(second).toMatchObject({ status: 'original', cached: true });
  expect(api.search).toHaveBeenCalledTimes(1);
  expect(api.search).toHaveBeenCalledWith('岁己', 20, { order: 'pubdate', page: 1 });
  expect(f.clips.detail('3354').evidence.preUploadPeerCoverage.status).toBe('original');
});

it('reuses intact precision evidence at upload only for the current recording and index generation', async () => {
  let now = 1_800_000_000_000;
  const api = apiWithSearch(), f = fixture(api, () => now);
  const check = (detail: any = f.detail) => f.gate.check('3354', detail, jest.fn(), jest.fn());
  const first = await f.gate.check('3354', f.detail, jest.fn(), jest.fn(), 'precision');
  expect(first).toMatchObject({ status: 'original', cached: false, checkpoint: 'precision' });
  expect(f.clips.detail('3354').evidence.preUploadPeerCoverage.checkpoint).toBe('precision');
  expect(await check()).toMatchObject({ status: 'original', cached: true, checkpoint: 'upload', evidencePath: first.evidencePath });
  const history = f.clips.peerCoverageHistory();
  expect(history.total).toBe(2);
  expect(history.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ checkpoint: 'precision', cached: false }),
    expect.objectContaining({ checkpoint: 'upload', cached: true, evidenceSha256: first.evidenceSha256 })
  ]));
  const receipt = fs.readdirSync(path.dirname(first.evidencePath!)).find(file => file.includes('-receipt-'))!;
  const audit = fs.readFileSync(path.join(path.dirname(first.evidencePath!), receipt), 'utf8');
  expect(audit).not.toContain('起因突然出现');
  expect(audit).not.toContain('source.mp4');
  const bytes = fs.readFileSync(first.evidencePath!, 'utf8');
  now += 15 * 60 * 1000 + 1;
  await check({ ...f.detail, title: '另一件事' });
  const renewed = await check();
  expect(renewed.cached).toBe(false);
  expect(renewed.evidencePath).not.toBe(first.evidencePath);
  expect(fs.readFileSync(first.evidencePath!, 'utf8')).toBe(bytes);
  expect(api.search).toHaveBeenCalledTimes(2);
  fs.appendFileSync(renewed.evidencePath!, ' ');
  expect((await check()).cached).toBe(false);
  const record = f.clips.record('3354'), metadata = f.clips.metadata(record);
  const newMedia = path.join(path.dirname(record.metadataPath), 'another.mp4');
  fs.writeFileSync(newMedia, 'new recording');
  atomicJson(record.metadataPath, { ...metadata, source: { ...metadata.source, mediaPath: newMedia } });
  expect((await check()).cached).toBe(false);
  expect(api.search).toHaveBeenCalledTimes(2);
});

it('records the blocked precision checkpoint even if no login was available for a comparison', async () => {
  const api = apiWithSearch(), f = fixture(api);
  f.config.bilibili.cookie = '';
  expect(await f.gate.check('3354', f.detail, jest.fn(), jest.fn(), 'precision')).toMatchObject({ status: 'needs_review' });
  expect(f.clips.peerCoverageHistory().items).toMatchObject([{ checkpoint: 'precision', status: 'needs_review', cached: false }]);
  expect(api.search).not.toHaveBeenCalled();
});

it('excludes another explicit perspective even when the description lists the source room', async () => {
  const peer = { bvid: 'BV1mD2YzgEbe', aid: '123', ownerId: '88', title: '【米汀/萤火虫】互动舞台现场（米汀视角）',
    description: '米汀 https://live.bilibili.com/31368705\n栞栞 https://live.bilibili.com/26966466',
    publishedAt: 1_800_000_000, duration: 2937, complete: false, cues: [] };
  const api = apiWithSearch([peer]);
  const f = fixture(api, undefined, { roomId: '26966466', streamerName: '小栞', registry: {
    shiori: { roomIds: ['26966466'], displayName: '栞栞' }, miting: { roomIds: ['31368705'], displayName: '米汀' }
  } });
  const result = await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  expect(result.status).toBe('original');
  expect(result.decision?.matches).toMatchObject([{ status: 'irrelevant', reason: expect.stringContaining('米汀视角') }]);
  expect(api.read).not.toHaveBeenCalled();
});

it('queries the current room host and retains a same-day eight-hour-old hit', async () => {
  const now = 1_800_000_000_000;
  const peer = { bvid: 'BV1abcdefgh1', aid: '123', ownerId: '88', title: '念了一堆人都没我，也没岁己', description: '',
    publishedAt: now / 1000 - 8 * 60 * 60, duration: 0, complete: false, cues: [] };
  const api = apiWithSearch([peer]); api.read.mockResolvedValue(peer);
  const f = fixture(api, now, { roomId: '26966466', streamerName: '小栞', registry: {
    shiori: { roomIds: ['26966466'], displayName: '栞栞', searchTags: ['栞栞'], aiClipName: '小栞' }
  } });
  const result = await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  expect(api.search).toHaveBeenCalledWith('栞栞', 20, { order: 'pubdate', page: 1 });
  expect(result.status).toBe('needs_review');
  expect(result.decision?.searches?.[0]).toMatchObject({ query: '栞栞', order: 'pubdate', page: 1, limit: 20 });
  expect(result.decision?.matches).toContainEqual(expect.objectContaining({ bvid: peer.bvid, status: 'subtitle_unavailable' }));
  expect(api.act).not.toHaveBeenCalled();
});

it('reuses one fresh recent index across different clips', async () => {
  const api = apiWithSearch();
  const f = fixture(api);
  const first = await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  const other = { ...f.detail, title: '另一条事件' };
  const second = await f.gate.check('3354', other, jest.fn(), jest.fn());
  expect(first.status).toBe('original');
  expect(second.status).toBe('original');
  expect(api.search).toHaveBeenCalledTimes(1);
});

it('refreshes the shared recent index after its short freshness window', async () => {
  let now = 1_800_000_000_000;
  const api = apiWithSearch(), f = fixture(api, () => now);
  await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  now += 15 * 60 * 1000 + 1;
  await f.gate.check('3354', { ...f.detail, title: '稍后同一事件' }, jest.fn(), jest.fn());
  expect(api.search).toHaveBeenCalledTimes(2);
});

it('keeps newly fetched videos in the shared six-hour rolling index', async () => {
  let now = 1_800_000_000_000;
  const recent = { bvid: 'BV1abcdefgh1', aid: '123', ownerId: '88', title: '刚刚发布的切片', description: '',
    publishedAt: Math.floor(now / 1000), duration: 0, complete: false, cues: [] };
  const api = apiWithSearch();
  api.search.mockImplementationOnce(async () => []).mockImplementationOnce(async () => [recent]);
  const f = fixture(api, () => now);
  await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  now += 15 * 60 * 1000 + 1;
  await f.gate.check('3354', { ...f.detail, title: '第二条切片' }, jest.fn(), jest.fn());
  const state = JSON.parse(fs.readFileSync(path.join(f.root, 'data/runtime/clip_peer_coverage_cache.json'), 'utf8'));
  expect(state.searchIndex.results.map((row: any) => row.bvid)).toContain(recent.bvid);
});

it('reuses peer subtitle details across clips while the rolling index is fresh', async () => {
  const peer = { bvid: 'BV1abcdefgh1', aid: '123', ownerId: '88', title: '待核字幕', description: '',
    publishedAt: 1_800_000_000, duration: 3, complete: true, cues: [
      { id: 'P1', start: 0, end: 1, text: '完全不同的话题' }, { id: 'P2', start: 1, end: 2, text: '另一段发展' }, { id: 'P3', start: 2, end: 3, text: '结束' }
    ] };
  const api = apiWithSearch([peer]); api.read.mockResolvedValue(peer);
  const f = fixture(api);
  await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  await f.gate.check('3354', { ...f.detail, title: '第二条切片' }, jest.fn(), jest.fn());
  expect(api.read).toHaveBeenCalledTimes(1);
});

it('a same-window historical hit outside the recent page is rechecked as a lead, never as an automatic receipt', async () => {
  const api = apiWithSearch();
  const f = fixture(api), record = f.clips.record('3354'), m = f.clips.metadata(record);
  const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(m.source.srtPath)).digest('hex');
  const peer = { bvid: 'BV1abcdefgh1', aid: '123', ownerId: '88', title: '旧标题', description: '旧简介', publishedAt: 1,
    duration: 30, complete: true, cues: [{ id: 'P1', start: 0, end: 1, text: '过时的字幕' }] };
  const previous = { status: 'covered', sourceSrtSha256: hash, sourceMediaPath: m.source.mediaPath, sourceWindow: m.window, peer };
  api.read.mockResolvedValue({ ...peer, complete: false, cues: [] });
  const check = () => f.gate.check('3354', f.clips.detail('3354'), jest.fn(), jest.fn(), 'precision');
  for (const patch of [{ sourceWindow: { ...m.window, end: 5 } }, { sourceSrtSha256: 'different' }, { sourceMediaPath: 'elsewhere.mp4' }]) {
    atomicJson(record.metadataPath, { ...m, curation: { ...previous, ...patch } });
    expect((await check()).status).toBe('original');
  }
  expect(api.read).not.toHaveBeenCalled();
  atomicJson(record.metadataPath, { ...m, curation: previous });
  const result = await check();
  expect(result).toMatchObject({ status: 'needs_review', cached: false });
  expect(result.decision?.searches?.[0]).toMatchObject({ bvids: [], previousBvids: [peer.bvid] });
  expect(f.clips.peerCoverageHistory().items.find(row => row.status === 'needs_review')?.searches[0])
    .toMatchObject({ bvids: [], previousBvids: [peer.bvid] });
  expect(api.read).toHaveBeenCalledWith(expect.objectContaining({ bvid: peer.bvid, cues: [], complete: false }));
  expect(api.search).toHaveBeenCalledTimes(1);
  expect(api.act).not.toHaveBeenCalled();
});

it('supports and blocks a confirmed duplicate', async () => {
  const peer = { bvid: 'BV1abcdefgh1', aid: '123', ownerId: '88', title: '同题成片', description: '', publishedAt: 1_800_000_000,
    duration: 3, complete: true, cues: [
      { id: 'P1', start: 0, end: 1, text: '起因突然出现' }, { id: 'P2', start: 1, end: 2, text: '事情继续发展' }, { id: 'P3', start: 2, end: 3, text: '结果完成收尾' }
    ] };
  const api = apiWithSearch([peer]); api.read.mockResolvedValue(peer);
  const f = fixture(api);
  (f.gate as any).request = async (prompt: string) => prompt.startsWith('你是B站切片查重') ? JSON.stringify({ items: [{ bvid: peer.bvid, relevant: true, score: 95, reason: '测试同题候选' }] }) : JSON.stringify({ sameEvent: true, complete: true, quality: true, reason: '对方完整覆盖同一事件',
    anchors: [{ sourceId: 'S1', peerId: 'P1', quote: '起因突然出现' }, { sourceId: 'S2', peerId: 'P2', quote: '事情继续发展' }],
    beats: { setup: { sourceId: 'S1', peerId: 'P1' }, development: { sourceId: 'S2', peerId: 'P2' }, payoff: { sourceId: 'S3', peerId: 'P3' } } });
  const result = await f.gate.check('3354', f.detail, jest.fn(), jest.fn());
  expect(result.status).toBe('covered');
  expect(api.has).toHaveBeenCalled();
  expect(f.clips.detail('3354').evidence.preUploadPeerCoverage.status).toBe('covered');
  expect(f.clips.peerCoverageHistory().items[0].support).toEqual(result.decision?.support);
  const calls = api.act.mock.calls.length;
  expect(await f.gate.check('3354', f.detail, jest.fn(), jest.fn(), 'precision')).toMatchObject({ status: 'covered', cached: true });
  expect(api.act).toHaveBeenCalledTimes(calls);
});

it('recovers a missing room from the checked DDTV source before searching', async () => {
  const api = apiWithSearch();
  const f = fixture(api, undefined, { roomId: '', streamerName: '', registry: {
    host: { roomIds: ['12345'], displayName: '测试主播' }
  } }, '录制-12345-20260101-090000-001-测试.mp4');
  expect((await f.gate.check('3354', f.detail, jest.fn(), jest.fn())).status).toBe('original');
  expect((api.search.mock.calls as any)[0][0]).toBe('测试主播');
});
