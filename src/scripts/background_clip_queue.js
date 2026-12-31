const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_QUEUE_DIRECTORY = path.join(os.tmpdir(), 'danmaku-to-summary-background-clip-queue');
const DEFAULT_POLL_MS = 500;
const DEFAULT_IDLE_GRACE_MS = 1000;
const DEFAULT_STALE_LOCK_MS = 60_000;
const WORKER_LOCK_NAME = 'worker.lock';
const WORKER_LAUNCH_NAME = 'worker.launch';

function normalizeBoolean(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
}

function normalizeInteger(value, fallback, minimum) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(minimum, Math.floor(parsed));
}

function getQueueConfig(rawConfig = {}, env = process.env) {
    const raw = rawConfig || {};
    const configuredDirectory = env.DANMAKU_BACKGROUND_CLIP_QUEUE_DIR
        || raw.directory
        || DEFAULT_QUEUE_DIRECTORY;
    return {
        enabled: normalizeBoolean(
            env.DANMAKU_BACKGROUND_CLIP_QUEUE_ENABLED ?? raw.enabled,
            true
        ),
        directory: path.resolve(String(configuredDirectory)),
        separateArchives: normalizeBoolean(raw.separateArchives, true),
        pollMs: normalizeInteger(env.DANMAKU_BACKGROUND_CLIP_QUEUE_POLL_MS ?? raw.pollMs, DEFAULT_POLL_MS, 100),
        idleGraceMs: normalizeInteger(
            env.DANMAKU_BACKGROUND_CLIP_QUEUE_IDLE_GRACE_MS ?? raw.idleGraceMs,
            DEFAULT_IDLE_GRACE_MS,
            0
        ),
        staleLockMs: normalizeInteger(
            env.DANMAKU_BACKGROUND_CLIP_QUEUE_STALE_LOCK_MS ?? raw.staleLockMs,
            DEFAULT_STALE_LOCK_MS,
            1000
        )
    };
}

function ensureQueueDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true });
}

let lastJobStamp = 0;
function createJobId() {
    // claimNextEntry sorts filenames. Two jobs on the same clock tick must
    // not race on their random suffixes. enqueuedAt still uses wall time.
    lastJobStamp = Math.max(Date.now(), lastJobStamp + 1);
    return `${lastJobStamp}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
}

function enqueueJob(job, config = {}) {
    if (!job || !job.payloadPath) {
        throw new Error('background clip queue job requires payloadPath');
    }

    const queueConfig = getQueueConfig(config);
    if (!queueConfig.enabled) {
        throw new Error('background clip queue is disabled');
    }

    ensureQueueDirectory(queueConfig.directory);
    const jobId = String(job.jobId || createJobId()).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (job.jobId) {
        for (const status of ['pending', 'working', 'done', 'failed']) {
            const existingPath = path.join(queueConfig.directory, `${jobId}.${status}.json`);
            if (fs.existsSync(existingPath)) return { ...JSON.parse(fs.readFileSync(existingPath, 'utf8')),
                status, queueDirectory: queueConfig.directory, entryPath: existingPath, reused: true };
        }
    }
    const pendingPath = path.join(queueConfig.directory, `${jobId}.pending.json`);
    const temporaryPath = path.join(
        queueConfig.directory,
        `.${jobId}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    const entry = {
        version: 1,
        jobId,
        enqueuedAt: new Date().toISOString(),
        payloadPath: path.resolve(String(job.payloadPath)),
        logPath: job.logPath ? path.resolve(String(job.logPath)) : null,
        roomId: job.roomId === undefined || job.roomId === null ? null : String(job.roomId)
    };

    try {
        fs.writeFileSync(temporaryPath, JSON.stringify(entry, null, 2), 'utf8');
        fs.renameSync(temporaryPath, pendingPath);
    } catch (error) {
        try {
            if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
        } catch {
            // Preserve the original enqueue failure.
        }
        throw error;
    }

    return {
        ...entry,
        queueDirectory: queueConfig.directory,
        pendingPath
    };
}

function countQueueEntries(directory) {
    try {
        return fs.readdirSync(directory).filter(file => /\.(pending|working)\.json$/i.test(file)).length;
    } catch {
        return 0;
    }
}

function readLockMetadata(lockPath) {
    try {
        return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch {
        return null;
    }
}

function isProcessAlive(pid) {
    const numericPid = Number(pid);
    if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
    try {
        process.kill(numericPid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

function removeStaleLock(lockPath, staleLockMs) {
    let stats;
    try {
        stats = fs.statSync(lockPath);
    } catch {
        return false;
    }

    const ageMs = Date.now() - Number(stats.mtimeMs || 0);
    if (ageMs < staleLockMs) return false;

    const metadata = readLockMetadata(lockPath);
    if (metadata?.pid && isProcessAlive(metadata.pid)) {
        return false;
    }

    try {
        fs.unlinkSync(lockPath);
        return true;
    } catch (error) {
        return error?.code === 'ENOENT';
    }
}

function isWorkerLockActive(directory, staleLockMs) {
    const lockPath = path.join(directory, WORKER_LOCK_NAME);
    if (!fs.existsSync(lockPath)) return false;
    if (removeStaleLock(lockPath, staleLockMs)) return false;
    return fs.existsSync(lockPath);
}

function claimWorkerLaunch(directory, staleLockMs) {
    ensureQueueDirectory(directory);
    if (isWorkerLockActive(directory, staleLockMs)) return null;

    const launchPath = path.join(directory, WORKER_LAUNCH_NAME);
    for (let attempt = 0; attempt < 3; attempt += 1) {
        if (isWorkerLockActive(directory, staleLockMs)) return null;
        let fd;
        const token = crypto.randomBytes(12).toString('hex');
        try {
            fd = fs.openSync(launchPath, 'wx');
            fs.writeSync(fd, JSON.stringify({
                pid: process.pid,
                token,
                startedAt: new Date().toISOString()
            }));
            fs.fsyncSync(fd);
            if (isWorkerLockActive(directory, staleLockMs)) {
                fs.closeSync(fd);
                try {
                    fs.unlinkSync(launchPath);
                } catch (error) {
                    if (error?.code !== 'ENOENT') throw error;
                }
                return null;
            }

            const closeDescriptor = () => {
                if (fd === undefined) return;
                try {
                    fs.closeSync(fd);
                } catch {
                    // The descriptor may already have been closed during shutdown.
                }
                fd = undefined;
            };

            return {
                launchPath,
                commit() {
                    closeDescriptor();
                },
                release() {
                    const metadata = readLockMetadata(launchPath);
                    const ownsLaunch = metadata?.token === token && Number(metadata?.pid) === process.pid;
                    closeDescriptor();
                    if (ownsLaunch) {
                        try {
                            fs.unlinkSync(launchPath);
                        } catch (error) {
                            if (error?.code !== 'ENOENT') throw error;
                        }
                    }
                }
            };
        } catch (error) {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // Preserve the original launch error.
                }
            }
            if (error?.code !== 'EEXIST') throw error;

            let stats;
            try {
                stats = fs.statSync(launchPath);
            } catch {
                continue;
            }
            if (Date.now() - Number(stats.mtimeMs || 0) < staleLockMs) return null;
            try {
                fs.unlinkSync(launchPath);
            } catch (unlinkError) {
                if (unlinkError?.code !== 'ENOENT') return null;
            }
        }
    }

    return null;
}

function clearWorkerLaunchMarker(directory) {
    try {
        fs.unlinkSync(path.join(directory, WORKER_LAUNCH_NAME));
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
}

function acquireWorkerLock(directory, staleLockMs, log = () => {}) {
    ensureQueueDirectory(directory);
    const lockPath = path.join(directory, WORKER_LOCK_NAME);

    for (let attempt = 0; attempt < 3; attempt += 1) {
        let fd;
        const token = crypto.randomBytes(12).toString('hex');
        try {
            fd = fs.openSync(lockPath, 'wx');
            fs.writeSync(fd, JSON.stringify({
                pid: process.pid,
                token,
                startedAt: new Date().toISOString()
            }));
            fs.fsyncSync(fd);

            const heartbeatMs = Math.max(1000, Math.min(10_000, Math.floor(staleLockMs / 3)));
            const heartbeat = setInterval(() => {
                try {
                    const now = new Date();
                    fs.futimesSync(fd, now, now);
                } catch {
                    // The worker will still be protected by the live PID check.
                }
            }, heartbeatMs);
            if (typeof heartbeat.unref === 'function') heartbeat.unref();

            return {
                lockPath,
                release() {
                    clearInterval(heartbeat);
                    let ownsLock = false;
                    const metadata = readLockMetadata(lockPath);
                    ownsLock = metadata?.token === token && Number(metadata?.pid) === process.pid;
                    try {
                        fs.closeSync(fd);
                    } catch {
                        // The descriptor may already have been closed during shutdown.
                    }
                    if (ownsLock) {
                        try {
                            fs.unlinkSync(lockPath);
                        } catch (error) {
                            if (error?.code !== 'ENOENT') {
                                log(`[background-clip-queue] 删除 worker 锁失败: ${error.message}`);
                            }
                        }
                    }
                }
            };
        } catch (error) {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // Ignore cleanup errors while another worker owns the lock.
                }
            }
            if (error?.code !== 'EEXIST') throw error;
            if (!removeStaleLock(lockPath, staleLockMs)) return null;
        }
    }

    return null;
}

function recoverWorkingEntries(directory) {
    ensureQueueDirectory(directory);
    for (const file of fs.readdirSync(directory)) {
        if (!/\.working\.json$/i.test(file)) continue;
        const workingPath = path.join(directory, file);
        let status = 'pending';
        try { if (JSON.parse(fs.readFileSync(workingPath, 'utf8')).status === 'failed') status = 'failed'; } catch { /* Claim and record malformed entries. */ }
        const pendingPath = workingPath.replace(/\.working\.json$/i, `.${status}.json`);
        try {
            fs.renameSync(workingPath, pendingPath);
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }
    }
}

function recordingResources(payloadPath) {
    const paths = [payloadPath];
    try {
        const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
        paths.push(payload.originalMediaPath, payload.processedMediaPath, payload.activityOptions?.mediaPath, payload.videoPathToDelete);
    } catch { /* Malformed payloads fail in the normal runner. */ }
    return paths.filter(file => typeof file === 'string' && file).map(file => {
        let full = path.resolve(file);
        try { full = fs.realpathSync(full); } catch { /* The source may already have been archived. */ }
        return process.platform === 'win32' ? full.toLowerCase() : full;
    });
}

function claimNextEntry(directory, lane, busy) {
    const pendingFiles = fs.readdirSync(directory)
        .filter(file => /\.pending\.json$/i.test(file))
        .sort();

    for (const file of pendingFiles) {
        const pendingPath = path.join(directory, file);
        let resources;
        try {
            const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
            if (Number(pending.nextAttemptAt || 0) > Date.now()) continue;
            if (lane && (pending.lane === 'archive') !== (lane === 'archive')) continue;
            resources = lane ? recordingResources(pending.payloadPath) : [];
            if (resources.some(key => busy.has(key))) continue;
        } catch { if (lane === 'archive') continue; /* Primary claims malformed entries. */ }
        const workingPath = pendingPath.replace(/\.pending\.json$/i, '.working.json');
        try {
            fs.renameSync(pendingPath, workingPath);
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw error;
        }

        try {
            return {
                entryPath: workingPath,
                resources,
                entry: JSON.parse(fs.readFileSync(workingPath, 'utf8'))
            };
        } catch (error) {
            return { entryPath: workingPath, error };
        }
    }

    return null;
}

function appendQueueLog(logPath, message) {
    if (!logPath) return;
    try {
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] [ERROR] ${message}\n`, 'utf8');
    } catch {
        // A missing or unwritable per-job log must not stop the queue worker.
    }
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function runQueueWorker(config, processJob, options = {}) {
    if (typeof processJob !== 'function') {
        throw new TypeError('background clip queue worker requires processJob');
    }

    const queueConfig = getQueueConfig(config);
    if (!queueConfig.enabled) {
        return { acquired: false, processed: 0, disabled: true, queueDirectory: queueConfig.directory };
    }

    const log = options.log || console.log;
    let lock = acquireWorkerLock(queueConfig.directory, queueConfig.staleLockMs, log);
    while (!lock && options.keepAlive) {
        await delay(Math.max(1000, queueConfig.pollMs));
        lock = acquireWorkerLock(queueConfig.directory, queueConfig.staleLockMs, log);
    }
    if (!lock) {
        return { acquired: false, processed: 0, disabled: false, queueDirectory: queueConfig.directory };
    }

    let processed = 0;
    try {
        clearWorkerLaunchMarker(queueConfig.directory);
        log(`[background-clip-queue] worker acquired pid=${process.pid} directory=${queueConfig.directory}`);
        recoverWorkingEntries(queueConfig.directory);
        const separate = queueConfig.separateArchives && typeof options.archiveWorker === 'function';
        const { writeJsonAtomic } = require('./clipping/candidate_subtitles');
        const processClaim = async (claimed, lane) => {
            try {
                if (claimed.error) {
                    throw new Error(`无法读取队列任务: ${claimed.error.message}`);
                }
                const result = lane === 'archive' ? await options.archiveWorker(claimed.entry)
                    : separate ? await processJob(claimed.entry, { deferArchives: true }) : await processJob(claimed.entry);
                if (separate && lane === 'highlights' && result?.archiveContinuation) {
                    const next = { ...claimed.entry, status: 'pending', lane: 'archive',
                        archiveContinuation: result.archiveContinuation, updatedAt: new Date().toISOString() };
                    writeJsonAtomic(claimed.entryPath, next);
                    fs.renameSync(claimed.entryPath, claimed.entryPath.replace(/\.working\.json$/i, '.pending.json'));
                    return;
                }
                processed += 1;
                fs.renameSync(claimed.entryPath, claimed.entryPath.replace(/\.working\.json$/i, '.done.json'));
            } catch (error) {
                const logMessage = `后台切片队列任务失败: ${error?.stack || error?.message || error}`;
                appendQueueLog(claimed.entry?.logPath, logMessage);
                log(`[background-clip-queue] ${logMessage}`);
                const failed = require('./workflow-runtime').loadWorkflow('clipping/activityRecovery')
                    .failedJob(claimed.entry || { attempts: 2 }, error, Date.now());
                if (failed.archiveContinuation?.ownFailure) {
                    // The next attempt must retry the failed highlight, unless held by recovery policy.
                    delete failed.lane;
                    delete failed.archiveContinuation;
                }
                writeJsonAtomic(claimed.entryPath, failed);
                fs.renameSync(claimed.entryPath, claimed.entryPath.replace(/\.working\.json$/i, `.${failed.status}.json`));
                // A settled job used to leave only a temp-directory marker nobody watched.
                if (failed.status === 'failed') {
                    try {
                        await require('./failed_job_notify').notifyFailedJob({ entry: failed, error, logPath: claimed.entry?.logPath });
                    } catch {
                        // Notification is best effort; the queue must keep draining.
                    }
                }
            }
        };
        await require('./background_clip_lanes.ts').drainClipLanes({
            ...queueConfig, separate, keepAlive: options.keepAlive,
            claim: (lane, busy) => claimNextEntry(queueConfig.directory, separate ? lane : null, busy),
            run: processClaim
        });
    } finally {
        lock.release();
    }

    return {
        acquired: true,
        processed,
        disabled: false,
        queueDirectory: queueConfig.directory,
        remaining: countQueueEntries(queueConfig.directory)
    };
}

module.exports = {
    DEFAULT_QUEUE_DIRECTORY,
    getQueueConfig,
    enqueueJob,
    countQueueEntries,
    claimWorkerLaunch,
    runQueueWorker
};
