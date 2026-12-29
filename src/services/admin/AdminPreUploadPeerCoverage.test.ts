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
  return { root, clips, gate, detail: clips.detail('3354') };
}
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function apiWithSearch(result: any[] = []) {
  return { accountId: jest.fn(async () => '99'), search: jest.fn(async () => result), read: jest.fn(), has: jest.fn(async () => false),
    act: jest.fn(async () => ({ ok: true })), defaultFolder: jest.fn(async () => '1') };
}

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
});

it('recovers a missing room from the checked DDTV source before searching', async () => {
  const api = apiWithSearch();
  const f = fixture(api, undefined, { roomId: '', streamerName: '', registry: {
    host: { roomIds: ['12345'], displayName: '测试主播' }
  } }, '录制-12345-20260101-090000-001-测试.mp4');
  expect((await f.gate.check('3354', f.detail, jest.fn(), jest.fn())).status).toBe('original');
  expect((api.search.mock.calls as any)[0][0]).toBe('测试主播');
});
