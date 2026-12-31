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
