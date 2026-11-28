import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { identifyActivitySongs, researchNewSongPresentation } from './songResearchRuntime';
import { lyricDigest } from './songIdentity';
import { bindTranscriptTitles } from './activityTitles';

test('automatic naming applies supported evidence, preserves pending approval, and handles catalog outages', async () => {
  const row = { kind: 'songs', activityReview: { status: 'pending' }, uploadReady: false };
  const identify = jest.fn(async () => ({ status: 'identified', evidencePath: 'evidence.json', identified: [{ name: '测试' }], unresolved: [] }));
  const apply = jest.fn(async () => ({ ...row, copy: { title: '测试' } }));
  expect(await researchNewSongPresentation(row, { identify, apply })).toMatchObject({ copy: { title: '测试' }, activityReview: { status: 'pending' } });
  expect(apply).toHaveBeenCalledWith('evidence.json');
  identify.mockClear();
  await researchNewSongPresentation({ ...row, activityReview: { status: 'approved' } }, { identify, apply });
  expect(identify).not.toHaveBeenCalled();
  identify.mockRejectedValueOnce(new Error('outage'));
  expect(await researchNewSongPresentation(row, { identify, apply })).toMatchObject({ songResearch: { status: 'needs_review' }, uploadReady: false });
});

test('research persists provenance without mutating the package and rejects a source change during search', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'song-research-'));
  try {
    const transcript = { path: path.join(root, 'source.srt'), sha256: lyricDigest('source') };
    fs.writeFileSync(transcript.path, 'source');
    const file = path.join(root, 'songs.json');
    const original = JSON.stringify({ type: 'stream_activity_submission', kind: 'songs', transcript, source: {},
      activities: [{ id: 'known', kind: 'song', name: '已有歌名', start: 0, end: 100 },
        { id: 'a', kind: 'song', start: 0, end: 100 }] });
    fs.writeFileSync(file, original);
    const rows = ['沿着安静的小路走到山坡那一头', '晚风把云朵悄悄推到我的窗口', '明天把这些故事写进新画册里头']
      .map((text, i) => ({ index: i + 1, start: i * 20, end: i * 20 + 5, text }));
    const io = { parse: () => rows, audience: async () => [], propose: jest.fn(async () => '{"queries":[]}'), catalog: {
      search: async () => [{ id: '123', name: '测试', artists: ['甲'] }],
      lyrics: async () => ({ id: '123', name: '测试', artists: ['甲'], lyrics: rows.map(row => row.text).join('\n'),
        url: 'https://music.163.com/song?id=123', lyricUrl: 'https://music.163.com/api/song/lyric?id=123&lv=-1&kv=-1&tv=-1', fetchedAt: new Date().toISOString() }) } };
    const result = await identifyActivitySongs(file, { unresolvedOnly: true }, io);
    expect(result.status).toBe('identified');
    expect(io.propose).toHaveBeenCalledTimes(1);
    expect(result.identified).toEqual([expect.objectContaining({ activityId: 'a' })]);
    expect(JSON.parse(fs.readFileSync(result.evidencePath, 'utf8')).items).toEqual([expect.objectContaining({ activityId: 'a', name: '测试' })]);
    expect(fs.existsSync(result.evidencePath)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    await expect(identifyActivitySongs(file, {}, { ...io, propose: async () => {
      fs.writeFileSync(transcript.path, 'changed'); return '{"queries":[]}';
    } })).rejects.toThrow('changed during');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('original-script boundary ASR identifies lyrics missing from the shared transcript and binds them to the source', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'song-independent-lyrics-'));
  try {
    const transcript = { path: path.join(root, 'source.srt'), sha256: lyricDigest('fallback') };
    fs.writeFileSync(transcript.path, 'fallback');
    const source = { mediaPath: 'recording.flv', mediaBytes: '9', mediaMtimeNs: '42' };
    const lines = ['真夜中の街をひとり歩いた', '雨上がりの空を見上げた', '明日の約束を手紙に書いた'];
    const audio = [{ start: 75, transcript: lines.map((text, i) => ({ start: i * 20, end: i * 20 + 3, text })) }];
    const decoded = JSON.stringify({ method: 'independent_local_asr', source, audio });
    const resultPath = path.join(root, 'LOCAL_AUDIO.json');
    fs.writeFileSync(resultPath, decoded);
    const event = { id: 'song', kind: 'song', start: 100, end: 220, verification: { method: 'independent_local_asr',
      localAudioEvidence: { resultPath, sha256: lyricDigest(decoded), audio } } };
    const file = path.join(root, 'songs.json');
    fs.writeFileSync(file, JSON.stringify({ type: 'stream_activity_submission', kind: 'songs', transcript,
      sourceSnapshot: source, activities: [event] }));
    const song = { id: '187', name: '真夜中の歌', artists: ['artist'] };
    const io = { parse: () => [{ index: 1, start: 113, end: 116, text: '误识别字幕' }], audience: async () => [],
      propose: async (prompt: string) => {
        expect(prompt).toContain(lines[0]);
        return JSON.stringify({ queries: [{ kind: 'name', query: song.name, segmentIndices: [2, 4], danmakuIndices: [] }] });
      }, catalog: { search: jest.fn(async () => [song]), lyrics: async () => ({ ...song, lyrics: lines.join('\n'),
        url: 'https://music.163.com/song?id=187', lyricUrl: 'https://music.163.com/api/song/lyric?id=187', fetchedAt: '2026-01-01' }) } };
    const result = await identifyActivitySongs(file, {}, io);
    expect(io.catalog.search).toHaveBeenCalledWith(song.name, 'name');
    expect(result.identified).toEqual([{ activityId: 'song', name: song.name, matchedLines: 3 }]);
    const { items } = JSON.parse(fs.readFileSync(result.evidencePath, 'utf8'));
    expect(bindTranscriptTitles(items, [event], io.parse(), transcript, source).items).toEqual(items);
    expect(() => bindTranscriptTitles(items, [{ ...event, start: 135 }], io.parse(), transcript, source)).toThrow();
    fs.writeFileSync(resultPath, decoded + '\n');
    expect(() => bindTranscriptTitles(items, [event], io.parse(), transcript, source)).toThrow('original audio packet');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
