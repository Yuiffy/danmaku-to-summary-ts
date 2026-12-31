/** One finite ASR grace period per serial evidence capture. The caller still
 * checks the claim and applies overlap limits before every child process. */
export interface FrameBatch {
    spentMs: number;
    total: number;
    index: number;
}

export function frameBatch(total: number): FrameBatch {
    return { spentMs: 0, total, index: 0 };
}

function singleFrame(args: string[]) {
    const frame = args.indexOf('-frames:v');
    return frame >= 0 && args[frame + 1] === '1';
}

/** Serial extraction adapters may compute each next sample from the previous
 * observation. Only adjacent reads for the same input and stage share a wait. */
export function serialFrameRunner<T>(run: (args: string[], options: Record<string, any>) => Promise<T>,
    total = 0, now = Date.now) {
    let previous: { key: string; at: number; batch: FrameBatch } | undefined;
    return async (args: string[], options: Record<string, any>) => {
        const last = previous;
        previous = undefined;
        if (!singleFrame(args) || !args.includes('-i') || options.frameBatch) return run(args, options);
        const key = JSON.stringify([args[args.indexOf('-i') + 1], options.stage]);
        const batch = last && key === last.key && now() - last.at <= 5000 && (!total || last.batch.index + 1 < total)
            ? { ...last.batch, index: last.batch.index + 1 } : frameBatch(total);
        const result = await run(args, { ...options, frameBatch: batch });
        previous = { key, batch, at: now() };
        return result;
    };
}

/** Idle, single-thread frame readers already use the tightest CPU profile.
 * Apply the decoder/filter cap too, so an additional CPU sample cannot
 * lower their budget further. Other media still go through the CPU guard. */
export function frameAtMinimum(args: string[], batch: FrameBatch | undefined, config: {
    priority?: string; threads?: number; cpuGuard?: { enabled?: boolean };
}) {
    return !!batch && singleFrame(args) && config.cpuGuard?.enabled === true
        && config.priority === 'idle' && config.threads === 1;
}

export async function admitMedia<T extends { asrGuard?: { enabled?: boolean; maxWaitMs?: number } }>(
    args: string[], config: T, batch: FrameBatch | undefined,
    wait: (config: T) => Promise<{ asrActive: boolean; waitedMs: number }>,
    active: () => boolean, boundedCapture?: FrameBatch
) {
    // A native inspection consists of one bounded mono decode and one short frame read.
    const format = args.at(-2);
    if (boundedCapture && args.at(-1) === 'pipe:1' && args.at(-3) === '-f'
        && (format === 's16le' || format === 'rawvideo') && boundedCapture.total === 2
        && boundedCapture.index === (format === 's16le' ? 0 : 1)) batch = boundedCapture;
    else if (!singleFrame(args)) return wait(config);
    const limit = Number(config.asrGuard?.maxWaitMs ?? 15000);
    if (!batch || !config.asrGuard?.enabled
        || !Number.isFinite(limit) || limit <= 0 || !Number.isFinite(batch.spentMs) || batch.spentMs < 0) {
        return wait(config);
    }
    const remaining = limit - batch.spentMs;
    // The guard interprets zero as unlimited. Never pass it a depleted budget.
    if (remaining <= 0) return { asrActive: active(), waitedMs: 0 };
    const result = await wait({ ...config, asrGuard: { ...config.asrGuard, maxWaitMs: remaining } });
    batch.spentMs += result.waitedMs;
    return result;
}
