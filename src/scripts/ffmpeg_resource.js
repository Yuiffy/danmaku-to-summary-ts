const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const DEFAULT_THREADS = 2;
const DEFAULT_PRIORITY = 'belowNormal';
const DEFAULT_ASR_CLAIM_FILE = require('path').join(os.tmpdir(), 'danmaku-to-summary-asr.claim');

const WINDOWS_PRIORITY_CLASSES = {
    idle: 'Idle',
    belownormal: 'BelowNormal',
    below_normal: 'BelowNormal',
    belowNormal: 'BelowNormal',
    normal: 'Normal',
    abovenormal: 'AboveNormal',
    above_normal: 'AboveNormal',
    aboveNormal: 'AboveNormal',
    high: 'High'
};

// Node can set Windows process priority directly. Spawning PowerShell for every
// FFmpeg stage creates a short-lived console process and is prone to flashing a
// window even when the child is marked hidden.
const WINDOWS_PRIORITY_VALUES = {
    Idle: os.constants?.priority?.PRIORITY_LOW ?? 19,
    BelowNormal: os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10,
    Normal: os.constants?.priority?.PRIORITY_NORMAL ?? 0,
    AboveNormal: os.constants?.priority?.PRIORITY_ABOVE_NORMAL ?? -7,
    High: os.constants?.priority?.PRIORITY_HIGH ?? -14
};

function normalizeThreads(value, fallback = DEFAULT_THREADS) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return Math.max(0, Math.floor(parsed));
}

function getFfmpegResourceConfig(config = {}) {
    const ffmpeg = config.audio?.ffmpeg || {};
    const cpuGuard = ffmpeg.cpuGuard || {};
    return {
        threads: normalizeThreads(process.env.FFMPEG_THREADS ?? ffmpeg.threads, DEFAULT_THREADS),
        priority: String(process.env.FFMPEG_PRIORITY || ffmpeg.priority || DEFAULT_PRIORITY),
        cpuGuard: {
            enabled: normalizeBoolean(process.env.FFMPEG_CPU_GUARD_ENABLED ?? cpuGuard.enabled, false),
            busyThreads: Math.max(1, normalizeThreads(cpuGuard.busyThreads, 2)),
            busyPercentThreshold: normalizeNumber(cpuGuard.busyPercentThreshold, 80, 1),
            resumePercentThreshold: normalizeNumber(cpuGuard.resumePercentThreshold, 60, 0),
            sampleIntervalMs: normalizeNumber(cpuGuard.sampleIntervalMs, 750, 50),
            waitMs: normalizeNumber(cpuGuard.waitMs, 5000, 50),
            maxWaitMs: normalizeNumber(cpuGuard.maxWaitMs, 0, 0),
            consecutiveBusySamples: normalizeNumber(cpuGuard.consecutiveBusySamples, 2, 1),
            consecutiveIdleSamples: normalizeNumber(cpuGuard.consecutiveIdleSamples, 2, 1)
        },
        asrGuard: {
            enabled: normalizeBoolean(
                process.env.DANMAKU_ASR_GUARD_ENABLED ?? ffmpeg.asrGuard?.enabled,
                false
            ),
            claimFile: String(
                process.env.DANMAKU_RESOURCE_STATE_FILE
                || ffmpeg.asrGuard?.claimFile
                || DEFAULT_ASR_CLAIM_FILE
            ),
            staleMs: normalizeNumber(ffmpeg.asrGuard?.staleMs, 15000, 1000),
            pollMs: normalizeNumber(ffmpeg.asrGuard?.pollMs, 1000, 100),
            maxWaitMs: normalizeNumber(ffmpeg.asrGuard?.maxWaitMs, 15000, 0),
            overlapThreads: normalizeThreads(ffmpeg.asrGuard?.overlapThreads, 1)
        },
        resourcePeak: {
            enabled: normalizeBoolean(ffmpeg.resourcePeak?.enabled, true),
            sampleIntervalMs: normalizeNumber(ffmpeg.resourcePeak?.sampleIntervalMs, 1000, 250),
            nvidiaSmiPath: String(
                process.env.NVIDIA_SMI_PATH
                || ffmpeg.resourcePeak?.nvidiaSmiPath
                || 'nvidia-smi'
            )
        }
    };
}

function normalizeBoolean(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
}

function normalizeNumber(value, fallback, minimum) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(minimum, parsed) : fallback;
}

function readCpuSnapshot() {
    return os.cpus().reduce((totals, cpu) => {
        const times = cpu.times || {};
        const total = Object.values(times).reduce((sum, value) => sum + Number(value || 0), 0);
        totals.idle += Number(times.idle || 0);
        totals.total += total;
        return totals;
    }, { idle: 0, total: 0 });
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function sampleCpuPercent(sampleIntervalMs = 750, dependencies = {}) {
    const snapshot = dependencies.snapshot || readCpuSnapshot;
    const sleep = dependencies.sleep || delay;
    const before = snapshot();
    await sleep(sampleIntervalMs);
    const after = snapshot();
    const idleDelta = Number(after.idle) - Number(before.idle);
    const totalDelta = Number(after.total) - Number(before.total);
    if (!Number.isFinite(totalDelta) || totalDelta <= 0) return 0;
    return Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
}

async function waitForCpuAvailability(stage, resourceConfig = {}, dependencies = {}) {
    const guard = resourceConfig.cpuGuard || {};
    if (!guard.enabled) return { waitedMs: 0, lastCpuPercent: null };

    const sample = dependencies.sampleCpuPercent
        || (() => sampleCpuPercent(guard.sampleIntervalMs, dependencies));
    const log = dependencies.log || console.log;
    const busyThreshold = normalizeNumber(guard.busyPercentThreshold, 80, 1);
    const busySamplesRequired = Math.floor(normalizeNumber(guard.consecutiveBusySamples, 2, 1));
    let lastCpuPercent = null;

    // Retain the async compatibility entry point, but admit busy stages with a
    // small thread budget instead of waiting indefinitely for a quiet machine.
    for (let busySamples = 0; busySamples < busySamplesRequired; busySamples++) {
        lastCpuPercent = Number(await sample());
        if (!Number.isFinite(lastCpuPercent)) {
            return { waitedMs: 0, lastCpuPercent: null };
        }
        if (lastCpuPercent < busyThreshold) {
            return { waitedMs: 0, lastCpuPercent };
        }
    }
    const budget = Math.max(1, normalizeThreads(guard.busyThreads, 2));
    const requested = normalizeThreads(resourceConfig.threads);
    const threads = requested > 0 ? Math.min(requested, budget) : budget;
    log(`[resource] CPU 繁忙，限线程继续 ${stage}: 当前=${lastCpuPercent.toFixed(0)}%，threads=${threads}, priority=idle`);
    return { waitedMs: 0, lastCpuPercent, resourceOverrides: { threads, priority: 'idle', cpuBusy: true } };
}

function isAsrClaimActive(resourceConfig = {}, dependencies = {}) {
    const guard = resourceConfig.asrGuard || {};
    if (!guard.enabled) return false;
    const stat = dependencies.stat || fs.statSync;
    try {
        const metadata = stat(guard.claimFile);
        const ageMs = Date.now() - Number(metadata.mtimeMs || 0);
        return ageMs >= 0 && ageMs <= normalizeNumber(guard.staleMs, 15000, 1000);
    } catch {
        return false;
    }
}

async function waitForAsrAvailability(stage, resourceConfig = {}, dependencies = {}) {
    const guard = resourceConfig.asrGuard || {};
    if (!guard.enabled) {
        return { waitedMs: 0, asrActive: false };
    }

    const sleep = dependencies.sleep || delay;
    const active = dependencies.isActive || (() => isAsrClaimActive(resourceConfig, dependencies));
    const pollMs = normalizeNumber(guard.pollMs, 1000, 100);
    const maxWaitMs = normalizeNumber(guard.maxWaitMs, 15000, 0);
    const log = dependencies.log || console.log;
    let waitedMs = 0;
    let announced = false;

    while (active()) {
        if (!announced) {
            announced = true;
            dependencies.onWait?.();
            log(`[resource] ASR 正在使用资源，延后 ${stage} 启动`);
        }
        if (maxWaitMs > 0 && waitedMs >= maxWaitMs) {
            log(`[resource] ASR 租约等待达到上限，继续 ${stage}: ${(waitedMs / 1000).toFixed(1)}s`);
            break;
        }
        const currentWaitMs = maxWaitMs > 0
            ? Math.min(pollMs, maxWaitMs - waitedMs)
            : pollMs;
        await sleep(currentWaitMs);
        waitedMs += currentWaitMs;
    }

    const asrActive = Boolean(active());
    if (announced && !asrActive) {
        log(`[resource] ASR 租约已释放，继续 ${stage}: 已等待 ${(waitedMs / 1000).toFixed(1)}s`);
    }
    return { waitedMs, asrActive };
}

function parseGpuTelemetry(output) {
    const rows = String(output || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => line.split(',').map(value => Number(String(value).trim())))
        .filter(values => values.length >= 3 && values.slice(0, 3).every(Number.isFinite));
    if (rows.length === 0) return null;

    return {
        utilization: Math.max(...rows.map(values => values[0])),
        memoryUsedMb: rows.reduce((sum, values) => sum + values[1], 0),
        memoryTotalMb: rows.reduce((sum, values) => sum + values[2], 0)
    };
}

async function readGpuTelemetry(nvidiaSmiPath = 'nvidia-smi') {
    if (process.platform !== 'win32' && process.platform !== 'linux') return null;
    const result = await execFileAsync(nvidiaSmiPath, [
        '--query-gpu=utilization.gpu,memory.used,memory.total',
        '--format=csv,noheader,nounits'
    ], {
        windowsHide: true,
        shell: false,
        timeout: 1500,
        maxBuffer: 64 * 1024
    });
    return parseGpuTelemetry(result.stdout || '');
}

function createGpuTelemetrySampler(readTelemetry = readGpuTelemetry) {
    const groups = new Map();
    return (nvidiaSmiPath, intervalMs, onSample, onError) => {
        const key = JSON.stringify([nvidiaSmiPath, intervalMs]);
        let group = groups.get(key);
        if (!group) {
            group = { listeners: new Set(), inFlight: false, timer: null };
            const sample = async () => {
                if (group.inFlight || group.listeners.size === 0) return;
                group.inFlight = true;
                try {
                    const snapshot = await readTelemetry(nvidiaSmiPath);
                    if (snapshot) for (const listener of group.listeners) listener.onSample(snapshot);
                } catch (error) {
                    for (const listener of group.listeners) listener.onError(error);
                } finally {
                    group.inFlight = false;
                }
            };
            group.timer = setInterval(sample, intervalMs);
            group.timer.unref?.();
            group.sample = sample;
            groups.set(key, group);
        }
        const listener = { onSample, onError };
        group.listeners.add(listener);
        // Each new stage gets an initial sample, coalesced with in-flight reads.
        queueMicrotask(group.sample);
        return () => {
            group.listeners.delete(listener);
            if (group.listeners.size === 0) {
                clearInterval(group.timer);
                if (groups.get(key) === group) groups.delete(key);
            }
        };
    };
}

const subscribeGpuTelemetry = createGpuTelemetrySampler();

function startResourcePeakMonitor(stage, options = {}) {
    const resourceConfig = options.resourceConfig || {};
    const peakConfig = resourceConfig.resourcePeak || {};
    if (peakConfig.enabled === false) {
        return { stop: () => null };
    }

    const intervalMs = normalizeNumber(peakConfig.sampleIntervalMs, 1000, 250);
    const cpuCount = Math.max(1, os.cpus().length || 1);
    const gpuTelemetryEnabled = options.gpuTelemetry === true;
    const nvidiaSmiPath = String(
        options.nvidiaSmiPath
        || peakConfig.nvidiaSmiPath
        || process.env.NVIDIA_SMI_PATH
        || 'nvidia-smi'
    );
    let lastSnapshot = readCpuSnapshot();
    let lastUsage = process.cpuUsage();
    let lastAt = process.hrtime.bigint();
    let hostPeak = null;
    let hostSum = 0;
    let hostSamples = 0;
    let nodePeak = null;
    let nodeCorePeak = null;
    let gpuAvailable = false;
    let gpuSum = 0;
    let gpuSamples = 0;
    let gpuPeak = null;
    let gpuMemoryUsedPeak = null;
    let gpuMemoryTotal = null;
    let gpuQueryErrors = 0;
    let samples = 0;
    let stopped = false;

    const sample = () => {
        if (stopped) return;
        const currentSnapshot = readCpuSnapshot();
        const idleDelta = currentSnapshot.idle - lastSnapshot.idle;
        const totalDelta = currentSnapshot.total - lastSnapshot.total;
        if (totalDelta > 0) {
            const hostPercent = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
            hostPeak = hostPeak === null ? hostPercent : Math.max(hostPeak, hostPercent);
            hostSum += hostPercent;
            hostSamples += 1;
        }
        lastSnapshot = currentSnapshot;

        const currentAt = process.hrtime.bigint();
        const elapsedMs = Math.max(0.1, Number(currentAt - lastAt) / 1e6);
        const usage = process.cpuUsage(lastUsage);
        const nodeCorePercent = ((usage.user + usage.system) / 1000) / elapsedMs * 100;
        const nodePercent = nodeCorePercent / cpuCount;
        nodeCorePeak = nodeCorePeak === null ? nodeCorePercent : Math.max(nodeCorePeak, nodeCorePercent);
        nodePeak = nodePeak === null ? nodePercent : Math.max(nodePeak, nodePercent);
        lastUsage = process.cpuUsage();
        lastAt = currentAt;
        samples += 1;
    };

    const unsubscribeGpu = gpuTelemetryEnabled
        ? subscribeGpuTelemetry(nvidiaSmiPath, intervalMs, snapshot => {
                if (stopped || !snapshot) return;
                gpuAvailable = true;
                gpuSum += snapshot.utilization;
                gpuSamples += 1;
                gpuPeak = gpuPeak === null ? snapshot.utilization : Math.max(gpuPeak, snapshot.utilization);
                gpuMemoryUsedPeak = gpuMemoryUsedPeak === null
                    ? snapshot.memoryUsedMb
                    : Math.max(gpuMemoryUsedPeak, snapshot.memoryUsedMb);
                gpuMemoryTotal = gpuMemoryTotal === null
                    ? snapshot.memoryTotalMb
                    : Math.max(gpuMemoryTotal, snapshot.memoryTotalMb);
            }, () => { if (!stopped) gpuQueryErrors += 1; })
        : () => {};

    const timer = setInterval(() => {
        sample();
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return {
        stop: () => {
            if (stopped) return null;
            clearInterval(timer);
            unsubscribeGpu();
            sample();
            stopped = true;
            const result = {
                stage: String(stage || 'ffmpeg'),
                hostCpuPeakPct: hostPeak === null ? null : Number(hostPeak.toFixed(2)),
                hostCpuAvgPct: hostSamples > 0 ? Number((hostSum / hostSamples).toFixed(2)) : null,
                nodeCpuPeakPct: nodePeak === null ? null : Number(nodePeak.toFixed(2)),
                nodeCorePeakPct: nodeCorePeak === null ? null : Number(nodeCorePeak.toFixed(2)),
                samples,
                gpuAvailable,
                gpuUtilPeakPct: gpuPeak === null ? null : Number(gpuPeak.toFixed(2)),
                gpuUtilAvgPct: gpuSamples > 0 ? Number((gpuSum / gpuSamples).toFixed(2)) : null,
                gpuMemoryUsedPeakMb: gpuMemoryUsedPeak === null ? null : Number(gpuMemoryUsedPeak.toFixed(2)),
                gpuMemoryTotalMb: gpuMemoryTotal === null ? null : Number(gpuMemoryTotal.toFixed(2)),
                gpuSamples,
                gpuQueryErrors
            };
            const parts = [
                `host_cpu_peak=${result.hostCpuPeakPct === null ? 'n/a' : `${result.hostCpuPeakPct}%`}`,
                `host_cpu_avg=${result.hostCpuAvgPct === null ? 'n/a' : `${result.hostCpuAvgPct}%`}`,
                `node_cpu_peak=${result.nodeCpuPeakPct === null ? 'n/a' : `${result.nodeCpuPeakPct}%`}`,
                `node_core_peak=${result.nodeCorePeakPct === null ? 'n/a' : `${result.nodeCorePeakPct}%`}`,
                `gpu_peak=${result.gpuUtilPeakPct === null ? 'n/a' : `${result.gpuUtilPeakPct}%`}`
            ];
            (options.log || console.log)(`[resource] 峰值 ${result.stage}: ${parts.join(', ')}, samples=${samples}`);
            if (typeof options.onStop === 'function') {
                options.onStop(result);
            }
            return result;
        }
    };
}

function withFfmpegResourceLimits(args, resourceConfig = {}) {
    const threads = normalizeThreads(resourceConfig.threads, DEFAULT_THREADS);
    if ((resourceConfig.cpuBusy || resourceConfig.hardThreadLimit) && threads > 0) {
        const limitedArgs = [...args];
        const threadFlag = flag => /^-threads(?::[av](?::\d+)?)?$/.test(flag);
        const filterFlag = flag => ['-filter_threads', '-filter_complex_threads'].includes(flag);
        for (let index = 0; index < limitedArgs.length - 1; index++) {
            if (!threadFlag(limitedArgs[index]) && !filterFlag(limitedArgs[index])) continue;
            const requested = Number(limitedArgs[index + 1]);
            limitedArgs[index + 1] = String(requested > 0 ? Math.min(requested, threads) : threads);
            index++;
        }
        // Input decoder and output encoder options have separate scopes. Filter
        // pools also need a cap; limiting only the encoder leaves CPU fan-out.
        const lastInput = limitedArgs.lastIndexOf('-i');
        limitedArgs.splice(lastInput < 0 ? 0 : lastInput + 2, 0, '-threads', String(threads));
        for (let index = lastInput; index >= 0; index--) {
            if (limitedArgs[index] !== '-i') continue;
            const previousInput = index > 0 ? limitedArgs.lastIndexOf('-i', index - 1) : -1;
            // Prepend defaults within each scope so an explicit smaller budget
            // later in that scope still wins.
            limitedArgs.splice(previousInput < 0 ? 0 : previousInput + 2, 0, '-threads', String(threads));
        }
        for (const flag of ['-filter_threads', '-filter_complex_threads']) {
            if (!limitedArgs.includes(flag)) limitedArgs.unshift(flag, String(threads));
        }
        return limitedArgs;
    }
    if (threads <= 0 || args.includes('-threads')) {
        return [...args];
    }

    const limitedArgs = [...args];
    const outputIndex = Math.max(limitedArgs.length - 1, 0);
    limitedArgs.splice(outputIndex, 0, '-threads', String(threads));
    return limitedArgs;
}

function applyFfmpegProcessPriority(pid, priority = DEFAULT_PRIORITY) {
    if (process.platform !== 'win32' || !pid) {
        return;
    }

    const priorityClass = WINDOWS_PRIORITY_CLASSES[String(priority)] || WINDOWS_PRIORITY_CLASSES[String(priority).toLowerCase()];
    if (!priorityClass || priorityClass === 'Normal') {
        return;
    }

    const safePid = Number(pid);
    if (!Number.isInteger(safePid) || safePid <= 0) {
        return;
    }

    const priorityValue = WINDOWS_PRIORITY_VALUES[priorityClass];
    if (!Number.isFinite(priorityValue)) {
        return;
    }

    try {
        os.setPriority(safePid, priorityValue);
    } catch {
        // The process may have exited between spawn and the priority update.
    }
}

module.exports = {
    DEFAULT_ASR_CLAIM_FILE,
    getFfmpegResourceConfig,
    withFfmpegResourceLimits,
    applyFfmpegProcessPriority,
    sampleCpuPercent,
    waitForCpuAvailability,
    isAsrClaimActive,
    waitForAsrAvailability,
    parseGpuTelemetry,
    createGpuTelemetrySampler,
    startResourcePeakMonitor
};
