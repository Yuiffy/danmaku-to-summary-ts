export {};
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { renderFilterGraph, passInputs } = require('./creativeRender.ts');
const { buildCreativeParts, stickerAss } = require('./creative_plan');
const { creativeInputs } = require('./creative_assets');

test('separate passes compact interleaved catalog indices and preserve repeated references', () => {
    expect(passInputs('[0:v:0]null[base];[2:v:0]copy[x];[4:v:0][2:v:0]overlay[vout]',
        ['-i', 'first.wav', '-i', 'a.png', '-i', 'next.wav', '-i', 'gesture.mp4'])).toEqual({
        args: ['-i', 'a.png', '-i', 'gesture.mp4'], filter: '[0:v:0]null[base];[1:v:0]copy[x];[2:v:0][1:v:0]overlay[vout]'
    });
    expect(() => passInputs('[2:a:0]', ['-i', 'a.wav'])).toThrow('Unbound');
    expect(() => passInputs('[1:a:0]', ['-vf', 'filter'])).toThrow('Invalid');
});

test.each([1, 2])('cleans PCM and long filter scripts even if pass %i fails', async failAt => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-passes-'));
    const frames = '[0:v:0]' + 'null,'.repeat(5100) + 'null[vout]';
    let count = 0;
    try {
        await expect(renderFilterGraph(async args => {
            count++;
            if (count === 1) {
                expect(args).toContain('pcm_f32le');
                expect(args).not.toContain('a.png');
                fs.writeFileSync(args.at(-1), 'pcm');
            } else {
                expect(args).toContain('2:a:0');
                expect(args).not.toContain('a.wav');
                expect(args).toContain('-filter_complex_script');
                expect(fs.readFileSync(args[args.indexOf('-filter_complex_script') + 1], 'utf8')).toContain('[1:v:0]copy[st]');
            }
            if (count === failAt) throw new Error('render failed');
        }, [], 'source.mp4', ['-i', 'a.wav', '-i', 'a.png'],
        { video: '[2:v:0]copy[st];' + frames, audio: '[1:a:0]anull[sub_a]', separateMix: true },
        [], path.join(dir, 'output.mp4'), {})).rejects.toThrow('render failed');
        expect(count).toBe(failAt);
        expect(fs.readdirSync(dir)).toEqual([]);
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
});

test('silent and existing edit graphs keep one render and preserve stream mappings', async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    for (const graph of ['plain', { video: 'v', audio: 'a', separateMix: false }]) {
        await renderFilterGraph(run, ['-threads', '1'], 'source.mp4', [], graph, ['-c:v', 'libx264'], 'out.mp4', {});
    }
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toEqual(['-y', '-threads', '1', '-i', 'source.mp4', '-filter_complex', 'plain',
        '-map', '[vout]', '-map', '[sub_a]', '-c:v', 'libx264', '-movflags', '+faststart', 'out.mp4']);
    expect(run.mock.calls[1][0]).toContain('v;a');
});

const realMedia = process.env.DANMAKU_TEST_REAL_MEDIA === '1' ? test : test.skip;
realMedia('real FFmpeg renders a growing PNG, left slide and a timed bubble chirp on a silent source', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-motion-'));
    const ff = args => {
        const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-threads', '1', ...args], { cwd: dir, windowsHide: true });
        if (result.status !== 0) throw new Error(result.error?.message || result.stderr.toString());
        return result.stdout;
    };
    try {
        ff(['-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=2.5', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2.5',
            '-c:v', 'ffv1', '-c:a', 'pcm_s16le', 'in.mkv']);
        ff(['-f', 'lavfi', '-i', 'color=c=white:s=64x64:d=0.1', '-frames:v', '1', 'asset.png']);
        const filePath = path.join(dir, 'asset.png');
        const sha256 = require('node:crypto').createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
        const layer = { id: 'asset', x: .22, y: .5, width: .2, heightLimit: .32, motion: 'pop', delay: 0, duration: 1.2 };
        const plan = { style: 'compact', duration: 2.5, effects: [{ start: .2, end: 1.4,
            sticker: { kind: 'composition', layers: [layer, { ...layer, x: .35, delay: .7, duration: .5, motion: 'slide' }] },
            danmaku: { style: 'bubble', side: 'right', text: 'Hi!', y: .08, size: 1 },
            sound: { id: 'bubble_pop', offsetSeconds: 0, levelDb: -6 } }] };
        const inputs = creativeInputs(plan, { asset: { id: 'asset', kind: 'sticker', filePath, sha256 } });
        fs.writeFileSync(path.join(dir, 'effects.ass'), stickerAss(plan, 320, 180));
        fs.writeFileSync(path.join(dir, 'empty.ass'), stickerAss({ effects: [] }, 320, 180));
        const parts = buildCreativeParts(plan, { width: 320, height: 180 }, 0, 2.5, 'empty.ass', 'effects.ass', inputs.bindings);
        await renderFilterGraph(async args => { ff(args); }, [], 'in.mkv', inputs.args, parts,
            ['-c:v', 'ffv1', '-c:a', 'pcm_s16le'], path.join(dir, 'final.mkv'), {});
        const pcm = ff(['-i', 'final.mkv', '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1']);
        const rms = (a, b) => {
            let n = 0;
            for (let i = a; i < b; i++) n += (pcm.readInt16LE(i * 2) / 32768) ** 2;
            return Math.sqrt(n / (b - a));
        };
        expect(rms(0, 2900)).toBeLessThan(.0001);
        expect(rms(3200, 5500)).toBeGreaterThan(.01);
        expect(rms(8000, 20000)).toBeLessThan(.0001);
        const counts = [0.1, .235, .4, 1.2, 1.8].map(t => {
            const bytes = ff(['-ss', String(t), '-i', 'final.mkv', '-frames:v', '1', '-vf', 'crop=160:180:0:0',
                '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1']);
            return bytes.filter(n => n > 75).length;
        });
        expect(counts[0] + counts[4]).toBe(0);
        expect(counts[1]).toBeGreaterThan(0);
        expect(counts[2]).toBeGreaterThan(counts[1] * 1.2);
        expect(counts[3]).toBeGreaterThan(counts[2]);
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
}, 30000);
