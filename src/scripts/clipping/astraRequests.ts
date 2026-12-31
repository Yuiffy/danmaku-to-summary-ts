const { resolve } = require('node:path');

type Data = Record<string, any>;
const ASTRA_MODEL = 'gpt-6.3-astra';
const official = 'https://api.openai.com/v1/responses';
const usageLedger = () => require('../workflow-runtime').loadWorkflow('ai/usage');

function astraSettings(root: Data, task: 'songAudio' | 'automaticAudio', usage = usageLedger) {
    const settings = root.clipMediaReview;
    const api = root.ai?.text?.daiYu;
    if (process.env.CLIP_ASTRA === '0' || settings?.[task] !== true || root.ai?.text?.enabled === false
        || api?.enabled === false || !api?.apiKey || !api.baseUrl || !usage()?.hasUsageRun?.()) return;
    const cap = settings.maxAudioSeconds ?? 600;
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > 1200) return;
    return { maxAudioSeconds: cap, videoRead: settings.videoRead === 'auto' && task === 'automaticAudio' };
}

// Resolve the project's current route once. A failed paid request must never be transparently
// replayed against another endpoint, especially with a stateless video conversation.
async function route(config: Data, io: Data) {
    const { preferOpenAI } = require('../../core/config/OpenAIFirst.ts');
    const gateway = config.baseUrl.replace(/\/(?:v1\/?)?$/u, '') + '/v1/responses';
    const target = new URL(gateway);
    if (target.username || target.password || target.search || target.hash
        || (target.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))) {
        throw new Error('Invalid Astra media endpoint');
    }
    const select = preferOpenAI(async (url: string, options: Data) => ({
        ok: true, provider: url === official ? 'openai' : 'daiYu',
        post: (body: string, signal: AbortSignal) => (io.fetch || require('node-fetch'))(url,
            { method: 'POST', headers: options.headers, body, signal, redirect: 'error', size: 4 * 1024 * 1024 })
    }), io.secretFile || resolve(__dirname, '../../../config/secret.json'));
    return select(gateway, { method: 'POST', body: JSON.stringify({ model: ASTRA_MODEL }),
        headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' } });
}

type Counts = { inputImages: number; inputAudioFiles: number; inputAudioSeconds: number };
const empty: Counts = { inputImages: 0, inputAudioFiles: 0, inputAudioSeconds: 0 };
async function startAstra(root: Data, phase: string, io: Data = {}) {
    const ledger = io.usage || usageLedger();
    const target = await route(root.ai.text.daiYu, io);
    const { journal } = require('../../core/config/UsageJournal.ts');
    const attempts: Data[] = [], started = Date.now();
    const timeout = Math.min(240000, Math.max(5000, io.timeoutMs || 120000));
    async function send(body: Data, counts: Counts = empty): Promise<Data> {
        if (!ledger.hasUsageRun()) throw new Error('Astra usage ledger unavailable');
        const encoded = JSON.stringify({ ...body, model: ASTRA_MODEL, store: false, stream: false, reasoning: { effort: 'low' } });
        if (Buffer.byteLength(encoded) > 48 * 1024 * 1024) throw new Error('Astra media request too large');
        const attempt: Data = { provider: target.provider, model: ASTRA_MODEL, status: 'failure', requestStarted: true, ...counts };
        const at = Date.now();
        let receipt: Data | undefined;
        let unsupported = false;
        try {
            const response = await target.post(encoded, AbortSignal.timeout(timeout));
            attempt.httpStatus = response.status;
            attempt.requestId = response.headers?.get?.('x-request-id') || null;
            const data = await response.json();
            receipt = data;
            Object.assign(attempt, { responseId: data?.id, responseModel: data?.model,
                usageFinal: !!data?.usage, ...ledger.mediaUsage(data?.usage || {}) });
            if (!response.ok) {
                unsupported = response.status === 400 && /unsupported.*video_read|video_read.*(?:unsupported|not supported)/iu.test(String(data?.error?.message));
                throw new Error('Provider rejected request');
            }
            if (data?.model !== ASTRA_MODEL || data.status !== 'completed' || !Array.isArray(data.output))
                throw new Error('Unverified Astra response');
            attempt.status = 'success';
            return data;
        } catch {
            // Do not serialize the actual provider response or the request in exceptions.
            if (!receipt) attempt.outcomeUnknown = true;
            throw Object.assign(new Error('Astra media request failed' + (attempt.httpStatus ? ' (HTTP ' + attempt.httpStatus + ')' : ' (outcome unknown)')),
                { unsupported, attempts });
        } finally {
            attempt.elapsedMs = Date.now() - at;
            attempts.push(attempt);
            journal(io.secretFile || resolve(__dirname, '../../../config/secret.json'), 'astra-' + phase,
                target.provider === 'openai' ? 'yuiffy-openai-api-provider' : 'sub2api',
                ASTRA_MODEL, attempt.httpStatus || 0, receipt);
            ledger.recordAiUsage(attempt);
        }
    }
    const { trackRequest } = require('./clipTelemetry.ts');
    return { provider: target.provider as string, attempts,
        request: (body: Data, counts?: Counts): Promise<Data> => trackRequest(phase,
            () => ledger.withUsagePhase(phase, () => send(body, counts))),
        finish(response: Data, nativeMedia: Data) {
            const text = response.output.filter((x: Data) => x.type === 'message' && x.role === 'assistant')
                .flatMap((x: Data) => x.content || []).filter((x: Data) => x.type === 'output_text').map((x: Data) => x.text).join('').trim();
            if (!text || response.output.some((x: Data) => x.type?.endsWith('_call'))) throw new Error('Missing final Astra review');
            return { text, meta: { provider: target.provider as string, model: ASTRA_MODEL, apiMode: 'responses',
                attempts, usage: response.usage, elapsedMs: Date.now() - started, nativeMedia } };
        }
    };
}
export type AstraSession = Awaited<ReturnType<typeof startAstra>>;
export type Media = { images: string[]; audio: { url: string; seconds: number }[] };

function mediaMessage(prompt: string, media: Media) {
    const { audio, images } = media;
    if (!audio.length || audio.length > 32 || images.length > 40 || !prompt.trim()
        || audio.some(({url, seconds}) => !/^data:audio\/(wav|mpeg);base64,[A-Za-z0-9+/]+=*$/u.test(url)
            || !Number.isFinite(seconds) || seconds <= 0)
        || images.some(url => !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+=*$/u.test(url))) throw new Error('Invalid Astra media input');
    const seconds = audio.reduce((n, a) => n + a.seconds, 0);
    if (seconds > 1200) throw new Error('Astra media duration exceeded');
    return { message: { role: 'user', content: [
        { type: 'input_text', text: prompt },
        ...audio.map(({ url }) => ({ type: 'input_audio', audio_url: url })),
        ...images.map(url => ({ type: 'input_image', image_url: url }))
    ] }, counts: { inputImages: images.length, inputAudioFiles: audio.length, inputAudioSeconds: seconds } };
}

async function audioReview(session: AstraSession, prompt: string, media: Media, maxTokens: number, reason?: string) {
    const { message, counts } = mediaMessage(prompt, media);
    const result = await session.request({ input: [message], max_output_tokens: maxTokens }, counts);
    return session.finish(result, { method: 'audio_keyframes', ...counts, ...(reason ? { reason } : {}) });
}

const requests = { ASTRA_MODEL, startAstra, astraSettings, mediaMessage, audioReview };
export type AstraRequests = typeof requests;
module.exports = requests;
