'use strict';

const { spawn } = require('child_process');
const configLoader = require('../config-loader');
const { DEFAULT_CLIP_TOPICS_CONFIG } = require('./topic_config');
const { probeMediaDuration } = require('./video_probe');
const {
    applyFfmpegProcessPriority,
    getFfmpegResourceConfig,
    isAsrClaimActive,
    startResourcePeakMonitor,
    waitForAsrAvailability,
    waitForCpuAvailability,
    withFfmpegResourceLimits
} = require('../ffmpeg_resource');

const { trackStep, mediaWait, mediaProgress } = require('./clipTelemetry.ts');
const { admitMedia, frameAtMinimum } = require('./frameBatch.ts');

function runFfmpeg(args, options = {}) {
    const batch = options.frameBatch;
    return trackStep(batch ? 'frames' : args.includes('-xerror') ? 'decode' : 'media',
        () => runMediaProcess(args, options), batch ? { frame: batch.index + 1, total: batch.total } : {});
}

async function runMediaProcess(args, options) {
    const capture = options.stdoutLimit;
    if (capture !== undefined && (args.at(-1) !== 'pipe:1' || !Number.isSafeInteger(capture)
        || capture < 1 || capture > 32 * 1024 * 1024)) throw new Error('Invalid bounded FFmpeg output');
    const resourceConfig = {
        ...(options.resourceConfig || getFfmpegResourceConfig(configLoader.getConfig())),
        ...(Number.isFinite(Number(options.threads ?? options.ffmpegThreads)) ? { threads: Number(options.threads ?? options.ffmpegThreads) } : {}),
        ...(process.env.DANMAKU_CLIP_ARCHIVE_WORKER === '1' ? { threads: 1, priority: 'idle', hardThreadLimit: true } : {})
    };
    const stage = options.stage || '话题切片 ffmpeg';
    const asrState = await admitMedia(args, resourceConfig, options.frameBatch,
        config => waitForAsrAvailability(stage, config, { onWait: () => mediaWait(0, 'asr') }),
        () => isAsrClaimActive(resourceConfig), capture ? options.nativeBatch : undefined);
    const effectiveResourceConfig = { ...resourceConfig };
    if (asrState.asrActive) {
        effectiveResourceConfig.hardThreadLimit = true;
        const overlapThreads = Math.max(1, Number(effectiveResourceConfig.asrGuard?.overlapThreads) || 1);
        effectiveResourceConfig.threads = Math.min(
            Number(effectiveResourceConfig.threads) || overlapThreads,
            overlapThreads
        );
        console.log(`[resource] ${stage} 与 ASR 重叠，FFmpeg threads=${effectiveResourceConfig.threads}`);
    }
    if (frameAtMinimum(args, options.frameBatch, effectiveResourceConfig)) effectiveResourceConfig.hardThreadLimit = true;
    else {
        const cpuState = await waitForCpuAvailability(stage, effectiveResourceConfig);
        Object.assign(effectiveResourceConfig, cpuState.resourceOverrides);
    }
    mediaWait(asrState.waitedMs, asrState.asrActive ? 'overlap' : effectiveResourceConfig.cpuBusy ? 'cpu' : undefined);
    return new Promise((resolve, reject) => {
        const ffmpegPath = options.ffmpegPath || 'ffmpeg';
        const progress = !capture && mediaProgress(args, options.progressSeconds);
        const commandArgs = withFfmpegResourceLimits(progress ? ['-progress', 'pipe:1', ...args] : args, effectiveResourceConfig);
        const timeoutMs = Math.max(1, Number(options.timeoutMs) || DEFAULT_CLIP_TOPICS_CONFIG.ffmpegTimeoutMs);
        const child = spawn(ffmpegPath, commandArgs, {
            stdio: ['ignore', capture || progress ? 'pipe' : 'ignore', 'pipe'],
            windowsHide: true,
            shell: false
        });
        applyFfmpegProcessPriority(child.pid, effectiveResourceConfig.priority);
        let resourcePeak = null;
        const peakMonitor = startResourcePeakMonitor(stage, {
            resourceConfig: effectiveResourceConfig,
            gpuTelemetry: options.gpuTelemetry === true,
            nvidiaSmiPath: options.nvidiaSmiPath,
            onStop: peak => {
                resourcePeak = peak;
                if (typeof options.onResourcePeak === 'function') {
                    options.onResourcePeak(peak);
                }
            }
        });
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const finish = (callback) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            peakMonitor.stop();
            callback();
        };
        const timeoutId = setTimeout(() => {
            timedOut = true;
            try {
                const killed = child.kill('SIGKILL');
                if (!killed) {
                    finish(() => reject(new Error(`ffmpeg timed out after ${timeoutMs}ms and could not be terminated`)));
                }
            } catch {
                finish(() => reject(new Error(`ffmpeg timed out after ${timeoutMs}ms and could not be terminated`)));
            }
        }, timeoutMs);
        const chunks = [];
        let bytes = 0;
        if (progress) child.stdout.on('data', progress);
        if (capture) child.stdout.on('data', chunk => {
            if (bytes > capture) return;
            bytes += chunk.length;
            if (bytes > capture) {
                child.kill('SIGKILL');
                return;
            }
            chunks.push(chunk);
        });
        child.stderr.on('data', chunk => {
            stderr = `${stderr}${chunk.toString()}`.slice(-32768);
        });
        child.on('error', error => finish(() => reject(error)));
        child.on('close', code => {
            finish(() => {
                if (timedOut) {
                    reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
                    return;
                }
                if (capture && bytes > capture) {
                    reject(new Error('FFmpeg exceeded bounded output'));
                    return;
                }
                if (code === 0) {
                    resolve({ stderr, resourcePeak, ...(capture ? { stdout: Buffer.concat(chunks, bytes) } : {}) });
                    return;
                }
                reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`));
            });
        });
    });
}

function probeVideoPacketsWithHashes(ffmpegPath, mediaPath, readInterval) {
    return new Promise((resolve, reject) => {
        const ffprobePath = resolveFfprobePath(ffmpegPath);
        const child = spawn(ffprobePath, [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_packets',
            '-show_entries', 'packet=pts_time,dts_time,flags,data_hash',
            '-show_data_hash', 'md5',
            '-of', 'json',
            '-read_intervals', readInterval,
            mediaPath
        ], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            shell: false
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString(); });
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('close', code => {
            if (code !== 0) {
                reject(new Error(`ffprobe packet hash probe exited with code ${code}: ${stderr.slice(-300)}`));
                return;
            }
            try {
                const parsed = JSON.parse(stdout || '{}');
                resolve(Array.isArray(parsed.packets) ? parsed.packets : []);
            } catch (error) {
                reject(new Error(`ffprobe packet hash output is invalid JSON: ${error.message}`));
            }
        });
    });
}

function resolveFfprobePath(ffmpegPath = 'ffmpeg') {
    const normalized = String(ffmpegPath || 'ffmpeg').trim() || 'ffmpeg';
    return normalized.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
}

function findMatchingPacketTime(roughPacket, sourcePackets, targetTime) {
    const hash = String(roughPacket?.data_hash || '').trim();
    if (!hash) return null;
    const matches = (sourcePackets || [])
        .filter(packet => String(packet?.data_hash || '').trim() === hash)
        .filter(packet => Number(packet?.dts_time ?? packet?.pts_time) <= Number(targetTime) + 0.5)
        .map(packet => Number(packet?.pts_time ?? packet?.dts_time))
        .filter(time => Number.isFinite(time) && time >= 0)
        .sort((a, b) => b - a);
    return matches.length > 0 ? matches[0] : null;
}

/**
 * Locate the stream-copy rough cut's real source origin by matching its first
 * compressed keyframe packet against a small source window. Packet hashing
 * avoids decoding and follows ffmpeg's actual demux seek, which can differ by
 * a full GOP from ffprobe's predicted keyframe on indexed FLV files.
 */
async function probeRoughCutSourceStart(ffmpegPath, sourcePath, roughPath, targetTime) {
    const roughPackets = await probeVideoPacketsWithHashes(ffmpegPath, roughPath, '%+#1');
    const roughPacket = roughPackets[0];
    if (!roughPacket?.data_hash) {
        throw new Error('rough cut has no hashable first video packet');
    }
    if (!String(roughPacket.flags || '').includes('K')) {
        throw new Error('rough cut first video packet is not a keyframe');
    }

    const lookbacks = [30, 120];
    for (const lookback of lookbacks) {
        const searchStart = Math.max(0, Number(targetTime) - lookback);
        const searchDuration = Math.max(2, Number(targetTime) - searchStart + 2);
        const sourcePackets = await probeVideoPacketsWithHashes(
            ffmpegPath,
            sourcePath,
            `${searchStart}%+${searchDuration}`
        );
        const matchedTime = findMatchingPacketTime(roughPacket, sourcePackets, targetTime);
        if (matchedTime !== null) return matchedTime;
    }
    throw new Error(`could not match rough cut first packet near source time ${targetTime}`);
}

async function probeRoughCutTimeOrigin(ffmpegPath, sourcePath, roughPath, targetTime,
    api = { probeRoughCutSourceStart, probeVideoPacketsWithHashes }) {
    const sourceStart = await api.probeRoughCutSourceStart(ffmpegPath, sourcePath, roughPath, targetTime);
    const [packet] = await api.probeVideoPacketsWithHashes(ffmpegPath, roughPath, '%+#1');
    const localStart = Number(packet?.pts_time ?? packet?.dts_time);
    if (!Number.isFinite(localStart)) throw new Error('rough cut has no valid first video timestamp');
    return sourceStart - localStart;
}

module.exports = { runFfmpeg, probeVideoPacketsWithHashes, resolveFfprobePath, findMatchingPacketTime, probeRoughCutSourceStart, probeRoughCutTimeOrigin, probeMediaDuration };
