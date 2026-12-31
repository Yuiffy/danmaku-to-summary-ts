import { admitMedia, frameBatch } from './frameBatch';
import { trackRequest, trackStage, trackStep, mediaWait } from './clipTelemetry';

const { waitForAsrAvailability } = require('../ffmpeg_resource');
const args = ['-ss', '20', '-frames:v', '1'];
const config = { asrGuard: { enabled: true, maxWaitMs: 15000, pollMs: 1000 } };

test('one capture spends one finite grace period and rechecks a changing ASR claim on every remaining frame', async () => {
    let busy = true, elapsed = 0;
    const batch = frameBatch(30);
    const active = jest.fn(() => busy);
    const wait = (settings: typeof config) => waitForAsrAvailability('test', settings, {
        isActive: () => busy, sleep: async (ms: number) => { elapsed += ms; }, log: () => {}
    });
    for (let i = 0; i < batch.total; ++i) {
        busy = i < 14 || i === 22;
        const admission = await admitMedia(args, config, batch, wait, active);
        expect(admission.asrActive).toBe(busy);
    }
    expect(active).toHaveBeenCalledTimes(29);
    expect(elapsed).toBe(15000);
    expect(config.asrGuard.maxWaitMs).toBe(15000);
    await admitMedia(['-i', 'video.mp4'], config, batch, wait, active);
    busy = true;
    await admitMedia(['-i', 'video.mp4'], config, batch, wait, active);
    await admitMedia(args, config, frameBatch(1), wait, active);
    expect(elapsed).toBe(45000);
});

test('partial release spends only actual polling time and an unlimited guard stays unlimited', async () => {
    const batch = frameBatch(3);
    const seen: number[] = [];
    const wait = async (settings: typeof config) => {
        seen.push(settings.asrGuard.maxWaitMs);
        return { waitedMs: 4000, asrActive: false };
    };
    await admitMedia(args, config, batch, wait, () => false);
    await admitMedia(args, config, batch, wait, () => false);
    await admitMedia(args, { asrGuard: { ...config.asrGuard, maxWaitMs: 0 } }, batch, wait, () => false);
    expect(seen).toEqual([15000, 11000, 0]);
});

test('stage snapshots include active work only and do not count nested AI adapters twice', async () => {
    const records: any[] = [];
    let time = 10;
    await trackStage('own', x => records.push(structuredClone(x)), () => trackStep('precision', async () => {
        await trackRequest('detail-1-topic-repair', () => trackRequest('detail-1-topic-repair', async () => { time += 30; }));
        await trackStep('frames', async () => { mediaWait(0, 'asr'); time += 100; mediaWait(100, 'overlap'); }, { frame: 1, total: 8 });
    }, { index: 2 }), () => time);
    expect(records).toContainEqual(expect.objectContaining({ waitingForAi: 1, current: expect.objectContaining({ phase: 'repair', index: 2 }) }));
    expect(records).toContainEqual(expect.objectContaining({ current: expect.objectContaining({ reason: 'asr', frame: 1, total: 8 }) }));
    expect(records.at(-1)).toMatchObject({ current: undefined, aiFinished: 1, asrWaitMs: 100, updatedAt: 140 });
    await expect(trackStage('own', () => { throw new Error('unwritable'); }, () => trackStep('media', async () => 'ok'))).resolves.toBe('ok');
});

test('adjacent unknown-length frame reads share a budget, and media, stalls and stage changes start fresh', async () => {
    const { serialFrameRunner, frameAtMinimum } = require('./frameBatch.ts');
    let time = 0;
    const before: (number | undefined)[] = [];
    const run = serialFrameRunner(async (_args: string[], settings: any) => {
        before.push(settings.frameBatch?.spentMs);
        if (settings.frameBatch) settings.frameBatch.spentMs += 1000;
    }, 0, () => time);
    const read = (stage = 'a', input = 'one') => run(['-i', input, ...args], { stage });
    await read(); await read(); time += 6000; await read();
    await read('b'); await read('b', 'two'); await read('b', 'two');
    await run(['-i', 'two', '-frames:v', '2'], { stage: 'b' });
    await read('b', 'two');
    expect(before).toEqual([0, 1000, 0, 0, 0, 1000, undefined, 0]);
    const minimum = { priority: 'idle', threads: 1, cpuGuard: { enabled: true } };
    expect(frameAtMinimum(args, frameBatch(5), minimum)).toBe(true);
    expect(frameAtMinimum(args, frameBatch(5), { ...minimum, threads: 2 })).toBe(false);
    expect(frameAtMinimum(args, frameBatch(5), { ...minimum, priority: 'normal' })).toBe(false);
    expect(frameAtMinimum(['-i', 'video.mp4'], frameBatch(5), minimum)).toBe(false);
    const command = require('../ffmpeg_resource').withFfmpegResourceLimits(
        ['-i', 'x', '-threads', '12', '-filter_threads', '8', 'out.jpg'], { threads: 1, hardThreadLimit: true });
    for (const flag of ['-threads', '-filter_threads', '-filter_complex_threads']) {
        expect(command).toContain(flag);
        command.forEach((value: string, i: number) => { if (value === flag) expect(command[i + 1]).toBe('1'); });
    }
});

test('bounded mono and interval capture share one wait, regular encodes never inherit that allowance', async () => {
    const wait = jest.fn(async () => ({ waitedMs: 15000, asrActive: true }));
    const active = jest.fn(() => true), batch = frameBatch(2);
    await admitMedia(['-f', 's16le', 'pipe:1'], config, undefined, wait, active, batch);
    batch.index++;
    expect(await admitMedia(['-f', 'rawvideo', 'pipe:1'], config, undefined, wait, active, batch))
        .toEqual({ asrActive: true, waitedMs: 0 });
    expect(active).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledTimes(1);
    await admitMedia(['-i', 'clip', 'out.mp4'], config, undefined, wait, active, batch);
    expect(wait).toHaveBeenCalledTimes(2);
});

test('only advancing FFmpeg times refresh the active step, across Windows and partial data records', async () => {
    const { mediaProgress } = require('./clipTelemetry.ts');
    let now = 100;
    const history: any[] = [];
    await trackStage('own', row => history.push(JSON.parse(JSON.stringify(row))), () => trackStep('media', async () => {
        const feed = mediaProgress(['-i', 'file.mkv', '-t', '170.701', 'file.mp4']);
        const sent = () => history.map(x => x.current).filter(x => x?.mediaMs);
        feed(Buffer.from('frame=1\r\nout_time_u'));
        feed(Buffer.from('s=85000000\r\nspeed=0.8x\r\nprogress=continue\r\n'));
        expect(sent()).toEqual([expect.objectContaining({ mediaMs: 85000, mediaDurationMs: 170701, speed: .8 })]);
        now += 6000;
        feed(Buffer.from('out_time_us=85000000\nprogress=continue\nout_time_us=N/A\nprogress=continue\n'));
        expect(sent()).toHaveLength(1);
        feed(Buffer.from('out_time_us=92000000\nspeed=N/A\nprogress=continue\n'));
        feed(Buffer.from('out_time_us=95000000\nprogress=continue\n'));
        expect(sent()).toHaveLength(2);
        expect(sent().at(-1).speed).toBeUndefined();
        feed(Buffer.from('out_time_us=170705000\nprogress=end\n'));
        expect(sent().at(-1).mediaMs).toBe(170705);
        for (const args of [['-progress', 'x', 'file.mp4'], ['-frames:v', '1', 'image.jpg'], ['-f', 's16le', 'pipe:1']])
            expect(mediaProgress(args)).toBeUndefined();
    }), () => now);
});
