import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { AdminSourceMedia } from './AdminSourceMedia';

jest.mock('child_process', () => ({ execFile: jest.fn() }));

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-playback-')); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });
it('matches the real keyframe time, shares concurrent requests and invalidates cached source changes', async () => {
  const file = path.join(directory, 'source.flv'); fs.writeFileSync(file, 'source');
  const run = jest.fn(async (_executable: string, args: string[]) => {
    if (args.includes('-movflags')) { fs.writeFileSync(args[args.length - 1], 'browser-mp4'); return ''; }
    if (args.includes('-copyts')) { fs.writeFileSync(args[args.length - 1], 'timestamped-mp4'); return ''; }
    return JSON.stringify({ packets: [{ flags: 'K_', data_hash: 'MD5:keyframe', pts_time: '90.5', dts_time: '90.42' }] });
  });
  const media = new AdminSourceMedia(path.join(directory, 'cache'), () => 'ffmpeg', run);
  const [first, concurrent] = await Promise.all([media.prepare(file, { start: 100, end: 120 }), media.prepare(file, { start: 100, end: 120 })]);
  expect(first.origin).toBeCloseTo(90.42); expect(concurrent).toEqual(first); expect(run).toHaveBeenCalledTimes(3);
  expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['-c', 'copy', '-ss', '0', '-copyts']));
  expect(await media.prepare(file, { start: 100, end: 120 })).toEqual(first); expect(run).toHaveBeenCalledTimes(3);
  fs.appendFileSync(file, 'changed');
  expect((await media.prepare(file, { start: 100, end: 120 })).file).not.toBe(first.file);
  expect(fs.readFileSync(file, 'utf8')).toBe('sourcechanged');
});
it('reuses a contextual cache window for nearby candidates on the same source', async () => {
  const file = path.join(directory, 'source.flv'); fs.writeFileSync(file, 'source');
  const run = jest.fn(async (_executable: string, args: string[]) => {
    if (args.includes('-movflags')) { fs.writeFileSync(args[args.length - 1], 'browser-mp4'); return ''; }
    if (args.includes('-copyts')) { fs.writeFileSync(args[args.length - 1], 'timestamped-mp4'); return ''; }
    return JSON.stringify({ packets: [{ flags: 'K_', pts_time: '40.5', dts_time: '40.42' }] });
  });
  const media = new AdminSourceMedia(path.join(directory, 'cache'), () => 'ffmpeg', run);
  const first = await media.prepare(file, { start: 100, end: 125 });
  const nearby = await media.prepare(file, { start: 208, end: 295 });
  expect(nearby).toMatchObject({ file: first.file, origin: first.origin, assetKey: first.assetKey, start: 208, end: 295 });
  expect(run).toHaveBeenCalledTimes(3);
});
it('does not let a legacy exact-window receipt block creation of a shared cache', async () => {
  const file = path.join(directory, 'source.flv'); fs.writeFileSync(file, 'source');
  const stat = fs.statSync(file), cache = path.join(directory, 'cache'), legacy = 'a'.repeat(64);
  fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, `${legacy}.mp4`), 'legacy');
  fs.writeFileSync(path.join(cache, `${legacy}.mp4.json`), JSON.stringify({ identity: {
    file, size: stat.size, mtime: stat.mtimeMs, start: 100, end: 120, version: 1 }, origin: 90.42 }));
  const run = jest.fn(async (_executable: string, args: string[]) => {
    if (args.includes('-movflags')) { fs.writeFileSync(args[args.length - 1], 'browser-mp4'); return ''; }
    if (args.includes('-copyts')) { fs.writeFileSync(args[args.length - 1], 'timestamped-mp4'); return ''; }
    return JSON.stringify({ packets: [{ flags: 'K_', pts_time: '90.5', dts_time: '90.42' }] });
  });
  const media = new AdminSourceMedia(cache, () => 'ffmpeg', run);
  const prepared = await media.prepare(file, { start: 100, end: 120 });
  expect(prepared.assetKey).not.toBe(legacy);
  expect(run).toHaveBeenCalledTimes(3);
});
it('passes fast-start browser formats through and refuses an FLV window without a valid keyframe timestamp', async () => {
  const file = path.join(directory, 'source.mp4'); fs.writeFileSync(file, 'source');
  const run = jest.fn(async (_executable: string, args: string[]) => {
    if (args.includes('-movflags')) { fs.writeFileSync(args[args.length - 1], 'mp4'); return ''; }
    if (args.includes('-copyts')) { fs.writeFileSync(args[args.length - 1], 'timestamped-mp4'); return ''; }
    return JSON.stringify({ packets: [{ flags: args[args.length - 1].endsWith('.mp4') ? '___' : 'K__', pts_time: '0' }] });
  });
  const cache = path.join(directory, 'cache'), media = new AdminSourceMedia(cache, () => 'ffmpeg', run);
  expect(await media.prepare(file, { start: 10, end: 12 })).toMatchObject({ file, origin: 0, direct: true, format: '.mp4' });
  expect(run).not.toHaveBeenCalled();
  const flv = path.join(directory, 'source.flv'); fs.writeFileSync(flv, 'flv');
  await expect(media.prepare(flv, { start: 10, end: 12 })).rejects.toThrow('原片时间');
  expect(fs.readdirSync(cache)).toEqual([]);
});

it('prepares a short window when an MP4 index is at the tail', async () => {
  const file = path.join(directory, 'tail-index.mp4');
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 32, 0);
  bytes.write('ftypisom', 4);
  bytes.write('mdat', 16);
  bytes.write('moov', 4 * 1024 * 1024 + 4);
  fs.writeFileSync(file, bytes);
  const run = jest.fn(async (_executable: string, args: string[]) => {
    if (args.includes('-movflags')) { fs.writeFileSync(args[args.length - 1], 'fast-start-window'); return ''; }
    if (args.includes('-copyts')) { fs.writeFileSync(args[args.length - 1], 'timestamped-window'); return ''; }
    return JSON.stringify({ packets: [{ flags: 'K_', data_hash: 'same', pts_time: '12.5', dts_time: '12.42' }] });
  });
  const media = new AdminSourceMedia(path.join(directory, 'cache'), () => 'ffmpeg', run);
  await expect(media.prepare(file, { start: 20, end: 22 })).resolves.toMatchObject({ direct: false, format: '.mp4' });
  expect(run).toHaveBeenCalledWith('ffmpeg', expect.arrayContaining(['-movflags', '+faststart']), expect.any(Number));
});

function slowProcesses(source: string, remuxMs: number, probeMs: number) {
  (execFile as unknown as jest.Mock).mockImplementation((_executable, args: string[], options, callback) => {
    const remux = args.includes('-copyts'), normalize = args.includes('-movflags'), file = args[args.length - 1];
    const duration = remux ? remuxMs : normalize ? 100 : probeMs;
    setTimeout(() => {
      if (duration > options.timeout) { callback({ killed: true, signal: 'SIGTERM' }, '', ''); return; }
      if (remux) { fs.writeFileSync(file, 'browser-mp4'); callback(null, '', ''); return; }
      if (normalize) { fs.writeFileSync(file, 'browser-mp4'); callback(null, '', ''); return; }
      callback(null, JSON.stringify({ packets: [{ flags: 'K_', data_hash: 'same-keyframe', pts_time: '90.5', dts_time: '90.42' }] }), '');
    }, Math.min(duration, options.timeout));
  });
}

it('prepares slow recordings whose source seek and local passes each take longer than 25 seconds', async () => {
  jest.useFakeTimers();
  const file = path.join(directory, 'large.flv'); fs.writeFileSync(file, 'source');
  slowProcesses(file, 26_000, 26_000);
  const media = new AdminSourceMedia(path.join(directory, 'cache'), () => 'ffmpeg');
  const ready = expect(media.prepare(file, { start: 100, end: 120 }, { forceRemux: true })).resolves.toMatchObject({ origin: 90.42, direct: false });
  await jest.advanceTimersByTimeAsync(53_000); await ready;
  const calls = (execFile as unknown as jest.Mock).mock.calls;
  expect(calls.slice(-3).map(call => call[2].timeout)).toEqual([90_000, 64_000, 38_000]);
  expect(fs.readFileSync(file, 'utf8')).toBe('source');
});

it('bounds all stages to one deadline, cleans partial output and permits a fresh retry', async () => {
  jest.useFakeTimers();
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const file = path.join(directory, 'large.flv'); fs.writeFileSync(file, 'source');
  slowProcesses(file, 60_000, 40_000);
  const cache = path.join(directory, 'cache'), media = new AdminSourceMedia(cache, () => 'ffmpeg');
  const failed = expect(media.prepare(file, { start: 100, end: 120 }, { forceRemux: true })).rejects.toThrow('准备超时');
  await jest.advanceTimersByTimeAsync(90_000); await failed;
  expect(fs.readdirSync(cache)).toEqual([]);
  expect(warning).toHaveBeenCalledWith('[admin/source-preview] process failed', expect.objectContaining({ stage: '时间校验', killed: true, timeoutMs: 30_000 }));
  slowProcesses(file, 10, 10);
  const ready = expect(media.prepare(file, { start: 100, end: 120 }, { forceRemux: true })).resolves.toMatchObject({ origin: 90.42 });
  await jest.advanceTimersByTimeAsync(200); await ready;
});

it.each([
  [{ code: 'ENOENT' }, '工具不可用'],
  [{ code: 1 }, '转封装失败']
])('reports actionable process errors and retains stderr in the local log', async (error, message) => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const file = path.join(directory, 'source.flv'); fs.writeFileSync(file, 'source');
  (execFile as unknown as jest.Mock).mockImplementation((_executable, _args, _options, callback) => callback(error, '', 'specific diagnostic'));
  const cache = path.join(directory, 'cache'), media = new AdminSourceMedia(cache, () => 'ffmpeg');
  await expect(media.prepare(file, { start: 100, end: 120 }, { forceRemux: true })).rejects.toThrow(message);
  expect(warning).toHaveBeenCalledWith('[admin/source-preview] process failed', expect.objectContaining({ stderr: 'specific diagnostic' }));
  expect(fs.readdirSync(cache)).toEqual([]);
});
it('keeps the media error when disposable cache cleanup fails', async () => {
  const file = path.join(directory, 'source.flv'), cache = path.join(directory, 'cache');
  fs.writeFileSync(file, 'source'); fs.mkdirSync(cache);
  const stale = path.join(cache, `${'a'.repeat(64)}.mp4`);
  fs.mkdirSync(stale); fs.utimesSync(stale, 1, 1);
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const media = new AdminSourceMedia(cache, () => 'ffmpeg', async (_, args) => {
    fs.mkdirSync(args[args.length - 1]);
    throw new Error('remux failed');
  });
  await expect(media.prepare(file, { start: 100, end: 120 })).rejects.toThrow('remux failed');
  expect(warn).toHaveBeenCalledTimes(2);
});

function writeIndexedFixture(file: string) {
  const header = Buffer.from('464c5601050000000900000000', 'hex');
  const tag = (codec: number, packet: number, ms: number, bytes: number) => {
    const buffer = Buffer.alloc(bytes);
    buffer[0] = codec === 0xaf ? 8 : 9;
    buffer.writeUIntBE(bytes - 15, 1, 3);
    buffer.writeUIntBE(ms, 4, 3);
    buffer[11] = codec; buffer[12] = packet;
    buffer.writeUInt32BE(bytes - 4, bytes - 4);
    return buffer;
  };
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, Buffer.concat([header, tag(0x17, 0, 0, 32), tag(0xaf, 0, 0, 32)]));
    for (let i = 0; i < 1024; i++) fs.writeSync(fd, tag(i % 8 ? 0x27 : 0x17, 1, i * 500, 32768));
  } finally { fs.closeSync(fd); }
}

it.each([true, false])('deep FLV seek verifies the keyframe and falls back on a truncated remux (complete=%s)', async complete => {
  const file = path.join(directory, 'large.flv');
  writeIndexedFixture(file);
  const calls: string[][] = [];
  const media = new AdminSourceMedia(path.join(directory, 'cache'), () => 'ffmpeg', async (_, args, __, input) => {
    calls.push(args);
    if (args.includes('pipe:0')) {
      expect(input?.seconds).toBe(100);
      expect(input?.offset).toBe(77 + 200 * 32768);
      expect(input?.header.length).toBe(77);
    }
    if (args.includes('-show_packets')) return JSON.stringify({
      packets: [{ flags: 'K_', dts_time: args.at(-1)?.endsWith('.source.partial.mp4') ? '99' : '0' }],
      format: { duration: complete ? '410' : '10' }
    });
    fs.writeFileSync(args.at(-1)!, 'mp4');
    return '';
  });
  const result = await media.prepare(file, { start: 402, end: 410 });
  expect(result.origin).toBe(complete ? 100 : 99);
  expect(calls[0]).toContain('pipe:0');
  expect(calls).toHaveLength(complete ? 2 : 5);
});
