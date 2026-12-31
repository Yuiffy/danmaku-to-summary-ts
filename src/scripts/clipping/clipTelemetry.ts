import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { loadWorkflow } from '../workflow-runtime.js';

type Usage = {
    requests: number; unknownCostRequests: number; knownEstimatedUsd: number; unknownUsageRequests: number;
    knownTokens: { promptTokens: number | null; completionTokens: number | null; cachedTokens: number | null };
};
type UsageReporter = (summary: Usage, id: string) => void;

// Each worker owns a single payload at a time. Keep prior attempts, including failed ones, on resume.
export function createUsageReporter(payloadPath: string, write: (file: string, value: object) => void): UsageReporter {
    const file = payloadPath + '.usage.json';
    const runs = new Map<string, object>();
    if (existsSync(file)) {
        try {
            const previous = JSON.parse(readFileSync(file, 'utf8'));
            if (previous.version === 1) for (const [id, item] of Object.entries(previous.runs)) runs.set(id, item as object);
        } catch { /* The individual, authoritative ledgers remain available. */ }
    }
    return (summary, id) => {
        if (!summary.requests) return;
        const { requests, knownEstimatedUsd, unknownCostRequests, unknownUsageRequests, knownTokens } = summary;
        runs.set(id, { requests, knownEstimatedUsd, unknownCostRequests, unknownUsageRequests,
            promptTokens: knownTokens.promptTokens, completionTokens: knownTokens.completionTokens, cachedTokens: knownTokens.cachedTokens });
        write(file, { version: 1, runs: Object.fromEntries(runs) });
    };
}

export function reportUsage(summary: Usage, id: string) {
    storage.getStore()?.job.report?.(summary, id);
}

export async function withHighlightUsage<T>(kind: string, file: string, payload: Record<string, any>, work: () => Promise<T>) {
    const mediaPath = payload.originalMediaPath || payload.processedMediaPath;
    if (!mediaPath || !['own', 'topics'].includes(kind)) return work();
    const usage = loadWorkflow('ai/usage');
    let result: T;
    await usage.runClipUsage({ kind, directory: file + '.usage', mediaPath, recording: { roomId: payload.roomId },
        notifyEnabled: false, onUsage: reportUsage }, async () => {
        result = await work();
        return { status: 'completed' };
    });
    return result!;
}

type Step = {
    phase: string;
    startedAt: number;
    index?: number;
    frame?: number;
    total?: number;
    mediaMs?: number;
    mediaDurationMs?: number;
    speed?: number;
    reason?: 'ai' | 'asr' | 'cpu' | 'overlap';
};
type Job = {
    stage: string;
    report?: UsageReporter;
    startedAt: number;
    active: Set<Step>;
    aiFinished: number;
    asrWaitMs: number;
    now(): number;
    save(value: object): void;
};
const storage = new AsyncLocalStorage<{ job: Job; step?: Step }>();

export function activeUsageFlow() {
    const current = storage.getStore();
    if (current?.step?.reason === 'ai') return 'clip-' + current.step.phase;
    return undefined;
}

function record(job: Job) {
    const active = Array.from(job.active);
    // A parent scope supplies identity and timing, but expose its more specific child first.
    const current = active.at(-1);
    try {
        job.save({ version: 1, pid: process.pid, stage: job.stage, startedAt: job.startedAt,
            updatedAt: job.now(), current, aiFinished: job.aiFinished, asrWaitMs: job.asrWaitMs,
            waitingForAi: active.filter(step => step.reason === 'ai').length });
    } catch { /* Observability must never change a publication decision or abort media work. */ }
}

export async function trackStage<T>(stage: string, save: Job['save'], work: () => Promise<T>, now = Date.now, report?: UsageReporter): Promise<T> {
    const job: Job = { stage, save, now, report, active: new Set(), startedAt: now(), aiFinished: 0, asrWaitMs: 0 };
    record(job);
    return storage.run({ job }, work);
}

export async function trackStep<T>(phase: string, work: () => Promise<T>, details: Partial<Omit<Step, 'startedAt' | 'phase'>> = {}): Promise<T> {
    const context = storage.getStore();
    if (!context) return work();
    const { job } = context;
    const step = { phase, startedAt: job.now(), index: context.step?.index, ...details };
    job.active.add(step);
    record(job);
    try { return await storage.run({ job, step }, work); }
    finally {
        job.active.delete(step);
        if (step.reason === 'ai') job.aiFinished++;
        record(job);
    }
}

export function trackRequest<T>(name: string, work: () => Promise<T>): Promise<T> {
    if (typeof name !== 'string') name = '';
    const phase = name.startsWith('recall-') ? 'recall' : name.startsWith('global-rank') ? 'rank'
        : name.endsWith('boundary-review') ? 'boundary' : name.includes('topic-repair') ? 'repair'
        : name.startsWith('detail-') ? 'detail' : name.startsWith('curation-') ? 'coverage'
        : name.startsWith('actor-review-source') ? 'source' : /^(actor-review|dialogue-evidence)/u.test(name) ? 'actor'
        : name.startsWith('creative-story') ? 'story' : name.startsWith('creative-visual') ? 'effects'
        : /^(quality-current|creative-qa)/u.test(name) ? 'quality' : name.includes('publication') ? 'publication'
        : name.startsWith('creative-') ? 'precision' : 'analysis';
    // The selection adapter may call the enhancement adapter for the same request.
    if (storage.getStore()?.step?.reason === 'ai') return work();
    return trackStep(phase, work, { reason: 'ai' });
}

export function mediaWait(waitedMs: number, reason?: Step['reason']) {
    const context = storage.getStore();
    if (!context?.step) return;
    context.job.asrWaitMs += waitedMs;
    context.step.reason = reason;
    record(context.job);
}

// Use FFmpeg's machine-readable records. Repeated timestamps are not progress.
// Short still captures and consumers of stdout keep their existing streams.
export function mediaProgress(args: string[], duration?: number) {
    const context = storage.getStore();
    const current = context?.step;
    if (!context || !current || !['media', 'decode'].includes(current.phase)
        || args.includes('-progress') || args.includes('-frames:v') || args.includes('-vn')
        || args.some(arg => /^pipe:/u.test(arg)) || args.includes('-') && current.phase !== 'decode'
        || (current.phase !== 'decode' && !/\.(?:mp4|mov|mkv|webm|ts)$/iu.test(args.at(-1) || ''))) return;
    const { job } = context;
    const offset = args.lastIndexOf('-t');
    const seconds = duration ?? (offset > args.lastIndexOf('-i') ? Number(args[offset + 1]) : NaN);
    let buffer = '', ms = 0, speed = 0, last = -Infinity;
    return (chunk: Buffer) => {
        const lines = (buffer + chunk.toString('ascii')).split(/\r?\n/u);
        buffer = (lines.pop() || '').slice(-128);
        for (const line of lines) {
            if (line.startsWith('out_time_us=')) ms = Math.floor(Number(line.slice(12)) / 1000);
            if (line.startsWith('speed=')) speed = Number(line.slice(6).trim().replace(/x$/u, ''));
            if (!line.startsWith('progress=')) continue;
            const now = job.now();
            if (Number.isSafeInteger(ms) && ms > (current.mediaMs ?? 0) && ms <= 86400000 && job.active.has(current)
                && (now - last >= 4000 || line === 'progress=end')) {
                current.mediaMs = ms;
                current.mediaDurationMs = Number.isFinite(seconds) && seconds > 0 && seconds <= 86400 && seconds * 1000 + 500 >= ms
                    ? Math.round(seconds * 1000) : undefined;
                current.speed = speed >= .001 && speed <= 1000 ? Number(speed.toPrecision(3)) : undefined;
                last = now;
                record(job);
            }
            ms = speed = 0;
        }
    };
}
