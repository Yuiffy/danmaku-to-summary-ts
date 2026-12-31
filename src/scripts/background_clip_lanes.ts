import { Worker } from 'node:worker_threads';

type Lane = 'highlights' | 'archive';
type QueueClaim = { entryPath: string; entry?: { payloadPath?: string }; resources?: string[] };
type Options = {
    separate: boolean;
    keepAlive?: boolean;
    idleGraceMs: number;
    pollMs: number;
    claim(lane: Lane, busy: Set<string>): QueueClaim | null;
    run(job: QueueClaim, lane: Lane): Promise<void>;
};

/** One lock and one owner for all queue mutations. A handoff becomes pending on
 * disk before freeing the fast lane. Only unrelated payloads can overlap. */
export async function drainClipLanes(options: Options): Promise<void> {
    const lanes: Lane[] = options.separate ? ['highlights', 'archive'] : ['highlights'];
    const running = new Map<Lane, Promise<void>>();
    const busy = new Set<string>();
    let emptySince: number | undefined;
    let fatal: unknown;
    let wake: (() => void) | undefined;
    try {
        for (;;) {
            if (fatal) throw fatal;
            for (const lane of lanes) {
                if (running.has(lane)) continue;
                const claim = options.claim(lane, busy);
                if (!claim) continue;
                const keys = claim.resources || (claim.entry?.payloadPath ? [claim.entry.payloadPath] : []);
                for (const key of keys) busy.add(key);
                emptySince = undefined;
                const task = options.run(claim, lane).catch(error => { fatal = error || new Error('Queue mutation failed'); })
                    .finally(() => {
                        running.delete(lane);
                        for (const key of keys) busy.delete(key);
                        wake?.();
                    });
                running.set(lane, task);
            }
            if (!running.size) {
                emptySince ??= Date.now();
                if (!options.keepAlive && Date.now() - emptySince >= options.idleGraceMs) break;
            }
            // A multi-hour archive must not retain one race handler for every poll.
            let timer: NodeJS.Timeout | undefined;
            await new Promise<void>(resolve => {
                wake = resolve;
                if (running.size < lanes.length) timer = setTimeout(resolve, options.pollMs);
            });
            clearTimeout(timer);
            wake = undefined;
        }
    } finally {
        // Never release the queue lock with a live archive writer.
        await Promise.allSettled(running.values());
    }
}

interface StageError { message: string; code?: string; type?: string }
export function runArchiveWorker(file: string, entry: Record<string, unknown>, config?: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
        // Separate JS globals keep the per-job console, config cache and workflow state isolated.
        // A worker thread exits with the queue owner and shares its PID for lock recovery.
        const worker = new Worker(file, { workerData: { archive: true, entry, config },
            env: { ...process.env, FFMPEG_THREADS: '1', FFMPEG_PRIORITY: 'idle', DANMAKU_CLIP_ARCHIVE_WORKER: '1' } });
        let receipt: { ok: boolean; message?: string; failures?: [string, StageError][] } | undefined;
        let failure: Error | undefined;
        worker.once('error', error => { failure = error; });
        worker.once('message', value => { receipt = value; });
        worker.once('exit', code => {
            if (failure) return reject(failure);
            if (code === 0 && receipt?.ok === true) return resolve();
            const error = new Error(receipt?.message || 'Archive worker exited without a completion receipt (' + code + ')');
            if (receipt?.failures?.length) Object.assign(error, { stageErrors: new Map(receipt.failures.map(([name, cause]) =>
                [name, Object.assign(new Error(cause.message), cause)])) });
            reject(error);
        });
    });
}
