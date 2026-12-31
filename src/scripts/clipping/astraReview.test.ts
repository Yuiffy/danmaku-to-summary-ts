import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { finalEvidence, songEvidence, wavUrl } from './astraEvidence';
const { planRead } = require('./astraVideo.ts');
const { reviewFinalMedia, reviewSongAudio, songReviewSettings } = require('./astraReview.ts');
const { startAstra, mediaMessage, astraSettings } = require('./astraRequests.ts');
const { trackStage, createUsageReporter, withHighlightUsage } = require('./clipTelemetry.ts');
const usage = require('../workflow-runtime').loadWorkflow('ai/usage');
const model = 'gpt-6.3-astra';
const image = 'data:image/jpeg;base64,AA==';
const root = { ai: { text: { daiYu: { enabled: true, baseUrl: 'http://127.0.0.1:19001', apiKey: 'gateway-test' } } },
    clipMediaReview: { songAudio: true, automaticAudio: true, videoRead: 'auto', maxAudioSeconds: 60 } };
const facts = { fullDecode: true, duration: 2, videoWidth: 320, videoHeight: 180, sourceFps: 12 };
const requested = { type: 'video_read_call', execution: 'client', video_id: 'final_clip', call_id: 'read1',
    start_seconds: 0, end_seconds: 2, modalities: ['audio', 'frames'], frames: { fps: 2, size: { width: 64, height: 36 } } };
const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ok":true}' }] };
const answer = (output = [message] as any[], props: any = {}) => ({ ok: true, status: 200, json: async () =>
    ({ status: 'completed', model, output, usage: { input_tokens: 1000, output_tokens: 10 }, ...props }) });
let directory: string, secretFile: string;
beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-media-'));
    secretFile = path.join(directory, 'private.json');
    fs.writeFileSync(secretFile, JSON.stringify({ providers: { daiYu: { apiKey: 'gateway-test' },
        'yuiffy-openai-api-provider': { enabled: true, apiKey: 'primary-test' } } }));
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
const run = (work: () => Promise<any>) => usage.runClipUsage({ kind: 'own', mediaPath: 'source', directory, notifyEnabled: false }, work);
const options = () => ({ root, mode: 'auto', budgetMode: 'log_only', facts, artifact: { output: { mediaPath: 'synthetic' } },
    prompt: 'test instruction', images: [image, image], mediaConfig: {} });
const capture = jest.fn(async (args: string[], limit: number) => Buffer.alloc(args.includes('-vn') ? 64000 : limit, 7));
const fail = () => { throw new Error('unexpected fallback'); };

test('official video read is stateless and sends full audio and cover exactly once, with one ledger row per exchange', async () => {
    const bodies: any[] = [];
    const fetch = jest.fn(async (url: string, init: any) => {
        expect(url).toBe('https://api.openai.com/v1/responses');
        expect(init.headers.Authorization).toBe('Bearer primary-test');
        bodies.push(JSON.parse(init.body));
        return answer(bodies.length === 1 ? [requested] : [message]);
    });
    const result = await run(() => reviewFinalMedia(options(), fail, { fetch, secretFile, capture }));
    expect(result).toMatchObject({ text: '{"ok":true}', meta: { model, provider: 'openai', nativeMedia: { method: 'video_read',
        inputAudioFiles: 2, inputImages: 6, read: { count: 4, start: 0, end: 2 } } },
        aiUsage: { requests: 2, estimatedUsd: .0168, knownTokens: { promptTokens: 2000, completionTokens: 20 } } });
    expect(bodies[0]).toMatchObject({ model, store: false, tool_choice: 'required', tools: [{ type: 'video_read', execution: 'client' }] });
    expect(JSON.stringify(bodies[0])).not.toContain('base64');
    expect(bodies[1].input[2]).toMatchObject({ type: 'video_read_call_output', call_id: 'read1', status: 'completed',
        output: { audio: { audio_url: expect.stringMatching(/^data:audio\/wav/) } } });
    expect(bodies[1].input[2].output.frames.map((f: any) => f.timestamp_seconds)).toEqual([0, .5, 1, 1.5]);
    expect(bodies[1].input[3].content.map((f: any) => f.type)).toEqual(['input_text', 'input_audio', 'input_image', 'input_image']);
    const ledger = fs.readFileSync(result.aiUsagePath, 'utf8');
    expect(ledger).toContain('publication-native');
    expect(ledger + JSON.stringify(result.meta)).not.toMatch(/base64|primary-test|gateway-test|test instruction|api.openai/);
});

test('a metadata call receives probed facts and only one bounded followup', async () => {
    const fetch = jest.fn().mockResolvedValueOnce(answer([{ type: 'video_metadata_call', execution: 'client', video_id: 'final_clip', call_id: 'meta' }]))
        .mockResolvedValueOnce(answer([requested])).mockResolvedValueOnce(answer());
    const result = await run(() => reviewFinalMedia(options(), fail, { fetch, secretFile, capture }));
    expect(result.aiUsage.requests).toBe(3);
    expect(JSON.parse(fetch.mock.calls[1][1].body).input[2]).toMatchObject({ type: 'video_metadata_call_output', call_id: 'meta',
        status: 'completed', output: { width: 320, height: 180, duration_seconds: 2, source_fps: 12, has_audio: true } });
});

test('gateway only receives one audio plus keyframes request and never a video tool', async () => {
    const fetch = jest.fn().mockResolvedValue(answer());
    const result = await run(() => reviewFinalMedia(options(), fail, { fetch, secretFile: secretFile + '.disabled', capture }));
    expect(result.meta).toMatchObject({ provider: 'daiYu', nativeMedia: { method: 'audio_keyframes', reason: 'gateway_audio' } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:19001/v1/responses');
    expect(JSON.parse(fetch.mock.calls[0][1].body).tools).toBeUndefined();
});

test('a known unsupported video tool falls back to audio and reports the missing usage, a timeout is never replayed', async () => {
    const fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 400,
        json: async () => ({ error: { message: 'Unsupported tool type: video_read' } }) }).mockResolvedValueOnce(answer());
    const result = await run(() => reviewFinalMedia(options(), fail, { fetch, secretFile, capture }));
    expect(result.meta.nativeMedia).toMatchObject({ method: 'audio_keyframes', reason: 'video_read_unsupported' });
    expect(result.aiUsage).toMatchObject({ requests: 2, unknownCostRequests: 1, estimatedUsd: null, knownEstimatedUsd: .0084 });
    fetch.mockClear().mockRejectedValue(new Error('private-url'));
    await expect(run(() => reviewFinalMedia(options(), fail, { fetch, secretFile, capture }))).rejects.toThrow('outcome unknown');
    expect(fetch).toHaveBeenCalledTimes(1);
    const file = fs.readFileSync(result.aiUsagePath, 'utf8');
    expect(file).not.toContain('private-url');
    expect(JSON.parse(file).summary).toMatchObject({ requests: 3, unknownCostRequests: 2 });
});

test.each([{ video_id: 'arbitrary-file' }, { execution: 'server' }, { modalities: ['frames'] }, { start_seconds: -.1 },
    { end_seconds: 2.01 }, { end_seconds: NaN }, { frames: { fps: 12 } }, { frames: { fps: 2, size: { width: 10000, height: 300 } } }])(
    'rejects unbound and out of budget reads (%p)', patch => {
        expect(planRead({ ...requested, ...patch }, { duration: 2, width: 320, height: 180 })).toBeUndefined();
    });

test('overlong clips, disabled, non-automatic, missing receipts and enforced CNY budgets stay on their existing path', async () => {
    const fetch = jest.fn(), fallback = jest.fn(async () => ({ text: 'legacy' }));
    const optionsList = [{ mode: 'shadow' }, { budgetMode: 'enforce' }, { facts: { ...facts, duration: 61 } },
        { facts: { ...facts, fullDecode: false } }, { root: { ...root, clipMediaReview: {} } }];
    for (const extra of optionsList) await run(() => reviewFinalMedia({ ...options(), ...extra }, fallback, { fetch, secretFile, capture }));
    await reviewFinalMedia(options(), fallback, { fetch, secretFile, capture });
    expect(fallback).toHaveBeenCalledTimes(optionsList.length + 1);
    expect(fetch).not.toHaveBeenCalled();
    expect(astraSettings(root, 'songAudio')).toBeUndefined();
    expect(() => mediaMessage('test', { audio: [{ url: 'https://other', seconds: 1 }], images: [] })).toThrow('Invalid');
});

test('bad media, duration and model mismatch never count as a passed review', async () => {
    await expect(finalEvidence(options().artifact, facts, async () => Buffer.alloc(800))).rejects.toThrow('duration');
    const fetch = jest.fn().mockResolvedValue(answer([message], { model: 'substitute' }));
    await expect(run(() => reviewFinalMedia(options(), fail, { fetch, secretFile, capture }))).rejects.toThrow('Astra');
    expect(fetch).toHaveBeenCalledTimes(1);
    const wav = Buffer.from(wavUrl(Buffer.alloc(64000), .25, 1.25).split(',')[1], 'base64');
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt32LE(40)).toBe(32000);
    expect(wav.length).toBe(32044);
});

test('song packets bind the exact independent files to ordered inline audio with no video tool or extra model', async () => {
    const audio = path.join(directory, 'packet.mp3'), frame = path.join(directory, 'frame.jpg');
    fs.writeFileSync(audio, 'original'); fs.writeFileSync(frame, 'jpeg');
    const hash = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const packet = { audio: [{ path: audio, mimeType: 'audio/mpeg', start: 32, end: 50 }], frames: [{ path: frame, sha256: hash(frame) }] };
    const local = { audio: [{ index: 1, start: 32, end: 50, sha256: hash(audio) }] };
    const fetch = jest.fn().mockResolvedValue(answer());
    const result = await run(async () => {
        const batch = { events: [{ event: { kind: 'song' } }], audioSeconds: 18 };
        expect(songReviewSettings(root, {}, batch)).toBeDefined();
        for (const args of [{ reviewPrelude: true }, { reviewAudio: true }, { request: fetch }]) expect(songReviewSettings(root, args, batch)).toBeUndefined();
        expect(songReviewSettings(root, {}, { ...batch, audioSeconds: 61 })).toBeUndefined();
        return reviewSongAudio(root, 'check host', packet, local, 60, 5000, { fetch, secretFile });
    });
    expect(result.aiUsage).toMatchObject({ requests: 1, inputImages: 1, inputAudioSeconds: 18 });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.tools).toBeUndefined();
    expect(body.input[0].content[1].audio_url).toMatch(/^data:audio\/mpeg/);
    fs.writeFileSync(audio, 'change');
    expect(() => songEvidence(packet, local, 60)).toThrow('changed');
});

test('job usage accumulates actual attempts on restart and preserves an array result', async () => {
    const file = path.join(directory, 'payload');
    for (const kind of ['own', 'topics', 'own']) {
        const report = createUsageReporter(file, (p: string, data: any) => fs.writeFileSync(p, JSON.stringify(data)));
        const result = await trackStage(kind, () => {}, () => withHighlightUsage(kind, file, { originalMediaPath: 'sample' }, async () => {
            const session = await startAstra(root, 'test', { secretFile, fetch: async () => answer() });
            await session.request({ input: [] });
            return [1, 2];
        }), Date.now, report);
        expect(result).toEqual([1, 2]);
    }
    const summary = JSON.parse(fs.readFileSync(file + '.usage.json', 'utf8'));
    expect(Object.keys(summary.runs)).toHaveLength(3);
    expect(Object.values(summary.runs).every((row: any) => row.requests === 1)).toBe(true);
});

const clean = { status: 'passed', issues: [], checks: { content: true, attribution: true, subtitles: true, visuals: true, policy: true } };
const regular = async () => ({ text: JSON.stringify(clean), meta: { model: 'gpt-6-luna', ledgerId: 'standard1' } });
const observation = (o = { status: 'clear', category: 'none', issue: '', at: null } as any) =>
    answer([{ ...message, content: [{ type: 'output_text', text: JSON.stringify(o) }] }]);
const selective = (key = 'a') => ({ ...options(), root: { ...root, clipMediaReview: {
    ...root.clipMediaReview, finalMode: 'selective', maxFinalReviewsPerStage: 2 } },
    artifact: { ...options().artifact, audioQa: { seams: [{ at: 1 }] } },
    media: { video: key.repeat(64), retained: [{ start: 0, end: 1.5, text: '片中字幕' }] },
    facts: { ...facts, sampledFrameTimes: [.9] } });

test('ordinary rejected, unresolved, continuous and oversized reviews never invoke premium capture or inference', async () => {
    const io = { fetch: jest.fn(), capture: jest.fn(), secretFile };
    const opts = selective();
    for (const [patch, res, reason] of [
        [{}, { ...clean, status: 'rejected' }, 'standard_blocked'],
        [{}, { ...clean, issues: ['wrong attribution'] }, 'standard_blocked'],
        [{}, { ...clean, checks: { ...clean.checks, visuals: false } }, 'standard_blocked'],
        [{ artifact: { ...opts.artifact, grounding: { issues: ['uncertain_source'] } } }, clean, 'standard_blocked'],
        [{ artifact: options().artifact }, clean, 'continuous'],
        [{ media: { ...opts.media, retained: [{ start: 0, end: 1, text: '字幕'.repeat(4000) }] } }, clean, 'oversize_packet']
    ] as const) {
        const response = await run(() => reviewFinalMedia({ ...opts, ...patch }, async () => ({ text: JSON.stringify(res) }), io));
        expect(response.text).toBe(JSON.stringify(res));
        expect(response.meta.mediaRoute).toEqual({ mode: 'standard', reason });
        expect(response.aiUsage.requests).toBe(0);
    }
    await expect(run(() => reviewFinalMedia(opts, async () => ({ text: '{}' }), io))).rejects.toThrow('invalid_publication');
    expect(io.capture).not.toHaveBeenCalled();
    expect(io.fetch).not.toHaveBeenCalled();
});

test('verified edit receives only edge and seam audio, a 4s tool interval, matching cues and independent standard QA', async () => {
    const opts = selective();
    const fetch = jest.fn().mockResolvedValueOnce(answer([{ ...requested, start_seconds: 18, end_seconds: 22 }]))
        .mockResolvedValueOnce(observation());
    const mockedCapture = async (args: string[], n: number) => Buffer.alloc(args.includes('-vn') ? 60 * 32000 : n, 7);
    const baseline = jest.fn(regular);
    const result = await run(() => reviewFinalMedia({ ...opts, prompt: 'full unique speaker metadata'.repeat(3000),
        facts: { ...opts.facts, duration: 60, sampledFrameTimes: [20] },
        media: { ...opts.media, retained: [...opts.media.retained, { start: 33, end: 35, text: '未送出的空档' }] },
        artifact: { ...opts.artifact, creativePlan: { workflow: 'creative', effects: [], duration: 60,
            timeline: { keep: [{ start: 0, end: 20 }, { start: 40, end: 80 }] } },
            audioQa: { version: 1, status: 'passed', issues: [], effects: [], spedSpans: [], sampleRate: 16000, channels: 2,
                dialogueBlocksChecked: 1, originalPcmSha256: '0'.repeat(64), renderedPcmSha256: '1'.repeat(64), seconds: 60,
                correlation: 1, gain: 1, originalGain: 1, peak: .3, outsideErrorRms: 0, listeningReview: 'not_required',
                listeningPolicy: 'verified_original_v1', seams: [{ at: 20, left: 20, right: 40, suspect: false, jump: .002 }] } }
    }, baseline, { fetch, secretFile, capture: mockedCapture }));
    expect(baseline).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ text: JSON.stringify(clean), meta: { model: 'gpt-6-luna', ledgerId: 'standard1',
        mediaRoute: { mode: 'selective', reason: 'cut', model, nativeMedia: { method: 'video_read',
            inputAudioSeconds: 20, inputImages: 9, inputAudioFiles: 4, read: { start: 18, end: 22, count: 8 } } } },
        aiUsage: { requests: 2, inputAudioSeconds: 20, estimatedUsd: .0168 } });
    const body = JSON.parse(fetch.mock.calls[1][1].body);
    expect(body.max_output_tokens).toBe(1200);
    const prompt = body.input.at(-1).content[0].text;
    expect(prompt).toContain('片中字幕');
    expect(prompt).not.toMatch(/speaker metadata|未送出的空档/);
    expect(Buffer.byteLength(prompt)).toBeLessThan(2500);
    const again = await run(() => reviewFinalMedia(opts, baseline, { fetch, secretFile, capture }));
    expect(again.meta.mediaRoute.reason).toBe('already_checked');
    expect(baseline).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
});

test('parallel and resumed reviews share a stage allowance without clearing a prior blocker', async () => {
    const fetch = jest.fn().mockResolvedValue(observation({ status: 'issue', category: 'caption', at: .5, issue: '缺少否定词' }));
    const io = { fetch, secretFile: secretFile + '.disabled', capture };
    const baseline = jest.fn(regular);
    const review = (id: string) => reviewFinalMedia(selective(id), baseline, io);
    const result = await run(async () => ({ reviews: await Promise.all(['a', 'b', 'c', 'd'].map(review)) }));
    expect(baseline).toHaveBeenCalledTimes(4);
    expect(result.aiUsage).toMatchObject({ requests: 2, estimatedUsd: .0168 });
    const flagged = result.reviews.filter((r: any) => r.meta.mediaRoute.mode === 'selective');
    expect(flagged).toHaveLength(2);
    for (const r of flagged) {
        expect(JSON.parse(r.text)).toMatchObject({ status: 'needs_review', issues: ['成片 0.5 秒，缺少否定词'],
            checks: { subtitles: false, policy: true } });
        expect(r.meta.mediaRoute.standardResponse).toBe(JSON.stringify(clean));
    }
    const ledger = JSON.parse(fs.readFileSync(result.aiUsagePath, 'utf8'));
    expect(ledger.runs[0].nativeFinals).toHaveLength(2);
    const digest = ledger.runs[0].nativeFinals[0].video;
    await expect(run(() => review(digest[0]))).rejects.toThrow('unresolved');
    const extra = await run(() => review('e'));
    expect(extra.meta.mediaRoute.reason).toBe('stage_limit');
    expect(fetch).toHaveBeenCalledTimes(2);
});

test('unknown and malformed paid results cannot be retried or approved through the allowance', async () => {
    const fetch = jest.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(observation({ status: 'passed' }));
    const io = { fetch, secretFile: secretFile + '.disabled', capture };
    const review = (id: string) => run(() => reviewFinalMedia(selective(id), regular, io));
    await expect(review('a')).rejects.toThrow('outcome unknown');
    await expect(review('a')).rejects.toThrow('unresolved');
    await expect(review('b')).rejects.toThrow('Invalid');
    await expect(review('b')).rejects.toThrow('unresolved');
    const result = await review('c');
    expect(result.meta.mediaRoute.reason).toBe('stage_limit');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.readFileSync(result.aiUsagePath, 'utf8')).summary)
        .toMatchObject({ requests: 2, unknownCostRequests: 1, knownEstimatedUsd: .0084, estimatedUsd: null });
});

test('the production Node source loader can decode a focused interval without a Jest transform', () => {
    const { execFileSync } = require('node:child_process');
    const source = `const { finalEvidence } = require('./src/scripts/clipping/astraEvidence.ts');
        finalEvidence({output: {mediaPath: 'fixture'}}, {duration: 2}, async () => Buffer.alloc(64000), 1.25)
          .then(v => process.stdout.write(String(v.focus))).catch(e => {console.error(e);process.exitCode=1});`;
    expect(execFileSync(process.execPath, ['-e', source], { encoding: 'utf8', timeout: 10000, windowsHide: true })).toBe('1.25');
});
