'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');
const { loadWorkflow } = require('../workflow-runtime');
const { writeJsonAtomic } = require('./candidate_subtitles');
const { createClipResourceAdaptiveScheduler } = require('./resource_scheduler');

async function curateSource(clips, kind, { rootConfig, config, info, options, parsed, outputRoot }) {
    if (!rootConfig.clipCuration?.enabled) return clips;
    const settings = rootConfig.ownStreamClips?.enhancements || config.enhancements || {};
    return loadWorkflow('clipping/peerCoverageRuntime').curateClipWindows(clips, {
        kind, config: rootConfig, info, sourceSrt: options.srtPath, sourceMedia: options.mediaPath,
        outputRoot, statePath: path.resolve(__dirname, '../../..', 'data/runtime/clip_peer_support.json'),
        segments: parsed.segments, planOnly: options.planOnly
    }, async (phase, prompt) => {
        if (rootConfig.ai?.text?.enabled === false || config.ai?.enabled === false) throw new Error('AI is disabled');
        return (await require('./enhancement_runner').requestStage({ ...settings.stageDefaults, ...settings.stages?.selection }, settings.budget,
            { ...info, sessionId: info.sessionId || options.srtPath },
            `curation-${phase}`, prompt)).text;
    });
}

function windowRecheck(kind, context) {
    const { rootConfig, info, options } = context;
    return loadWorkflow('clipping/peerCoverageRuntime').createWindowRecheck?.(kind, rootConfig.clipCuration, info.roomId,
        async (clip, source) => (await curateSource([clip], kind, { ...context, options: { ...options,
            mediaPath: source.mediaPath, srtPath: source.srtPath, planOnly: options.planOnly || !!options.planPath } }))[0]);
}

// Both producers supply their parsed source and media facade; no parent CLI imports.
async function applyStyles(results, context) {
    const { config, rootConfig, info, topic, parsed, danmaku, options } = context;
    const styles = config.editorialStyles;
    if (!styles?.enabled || options.planOnly) return results;
    const workflow = loadWorkflow('clipping/editorialSelection');
    const kind = context.clips || results[0]?.mode === 'own_stream_fun_review' ? 'own' : 'topic';
    const recheck = context.recheck || windowRecheck(kind, context);
    const settings = { ...rootConfig.ownStreamClips?.enhancements, ...config.enhancements };
    const scheduler = context.scheduler || createClipResourceAdaptiveScheduler({ ownConfig: config, rootConfig });
    const withMedia = async work => { const lease = await scheduler.acquire(); try { return await work(lease.profile); } finally { lease.release(); } };
    const ffmpegPath = options.ffmpegPath || rootConfig.ffmpegPath || 'ffmpeg';
    const ffprobe = topic.resolveFfprobePath(ffmpegPath);
    const mediaIO = loadWorkflow('clipping/editorialMedia').editorialMediaIO(config, ffprobe,
        args => withMedia(profile => topic.runFfmpeg(args, { ...config, ffmpegPath, threads: profile?.ffmpegThreads })));
    const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const request = (phase, prompt) => {
        if (rootConfig.ai?.text?.enabled === false || config.ai?.enabled === false) throw new Error('AI is disabled');
        return require('./enhancement_runner').requestStage({ ...settings.stageDefaults, ...settings.stages?.selection }, settings.budget,
            { ...info, sessionId: info.sessionId || options.srtPath, outputContract: { key: 'choices', type: 'array' } }, phase, prompt);
    };
    return workflow.applyEditorialChoices(results, styles, {
        priorStyle: context.quotaDelivery && (row => context.quotaDelivery.priorStyle(row.window.index)),
        finalize: context.quotaDelivery?.review,
        candidate: async (artifact, id) => {
            const binding = { baselineMediaSha256: digest(artifact.output.mediaPath), baselineSubtitlesSha256: digest(artifact.output.srtPath),
                baselineMetadataSha256: digest(artifact.output.metadataPath) };
            return { id, title: artifact.copy.title, binding, duration: (await mediaIO.probe(artifact.output.mediaPath)).duration,
                precedingAudience: (danmaku || []).filter(row => row.time >= artifact.window.start - 120 && row.time <= artifact.window.start)
                    .slice(-24).map(({ time, text }) => ({ time, text })),
                subtitles: loadWorkflow('clipping/editorialStyle').parseSrt(fs.readFileSync(artifact.output.srtPath, 'utf8')) };
        },
        request: async prompt => (await request('editorial-style-selection', prompt)).text,
        highlight: async (baseline, plan) => {
            const revision = await loadWorkflow('clipping/editorialRuntime').renderHighlightFirst({
                metadata: baseline.output.metadataPath,
                opManifest: path.resolve(__dirname, '../../..', workflow.chooseOpManifest(styles)),
                plan,
                output: path.join(path.dirname(baseline.output.metadataPath), `highlight-first-${randomUUID()}`)
            }, mediaIO);
            const current = { ...baseline, style: 'highlight_first', generatedAt: revision.generatedAt,
                sourceWindow: { ...baseline.window }, window: { ...baseline.window, duration: revision.output.duration },
                editorialTimeline: revision.editorialTimeline,
                qaRequired: true, qaResult: { version: 1, status: 'pending' },
                output: { ...baseline.output, ...revision.output,
                    copyPath: path.join(path.dirname(revision.output.metadataPath), 'COPY.md') } };
            delete current.publicationReview; delete current.publicationDecision; delete current.automaticQaRepair;
            // Same complete body and public copy, new artifact hashes; final content/OP QA still required.
            return require('./actor_artifact_binding').bindActorArtifacts(current);
        },
        precision: async (baseline, reason, contextDanmakuAt) => {
            if (rootConfig.ai?.text?.enabled === false || config.ai?.enabled === false) throw new Error('AI is disabled');
            if (recheck && !baseline.candidateBundle) {
                const latest = await recheck(baseline, baseline.window, undefined, !options.planPath);
                baseline = { ...baseline, ...latest };
                if (baseline.curation.status !== 'original') return { ...baseline, uploadReady: false,
                    creativeResult: { version: 1, status: 'kept_original', reason: baseline.curation.reason || '精切前同题复查未通过' } };
            } else if (!baseline.candidateBundle && !loadWorkflow('clipping/peerCoverageRuntime').createWindowRecheck
                && baseline.curation && baseline.curation.status !== 'original') throw new Error('精切前同题核查未通过');
            const precisionExperiment = { version: 1, selected: true, reason, selectionMode: 'editorial_style' };
            const clip = { ...baseline.copy, ...(context.clips?.[baseline.window.index - 1] || {}), ...baseline.window,
                attributionRequired: baseline.attributionRequired, attributionReview: baseline.attributionReview,
                grounding: baseline.publicationKind === 'keyword_topic' ? undefined : baseline.grounding, precisionExperiment };
            const precisionConfig = { ...config, enhancements: { ...settings, enabled: true, workflow: 'creative' } };
            const contextQuestion = contextDanmakuAt === undefined ? undefined
                : loadWorkflow('clipping/creativeContext').contextQuestion(contextDanmakuAt, danmaku, baseline.window);
            let current = await require('./creative_runner').runCreativeEnhancement({ ...baseline, precisionExperiment }, {
                config: precisionConfig, info, parsed, danmaku, source: baseline.source,
                options: { ...options, config: rootConfig, creativeContextQuestion: contextQuestion,
                    ...loadWorkflow('clipping/editComparison').ownPrecisionOptions(info.roomId, baseline, options, !!settings.creative?.assetManifest) }, topic, clip,
                subtitleEvidence: context.evidence || require('./subtitle_evidence').buildSubtitleEvidence(parsed.segments),
                execution: { withMedia, recheck: baseline.candidateBundle ? undefined : recheck }
            }, { requestStage: require('./enhancement_runner').requestStage,
                probeMedia: (file, executable) => mediaIOProbe(file, executable || ffprobe) });
            if (current.creativeResult?.status === 'edited' && clip.attributionRequired) current = require('./precision_actor_review')
                .finalizePrecisionActors(current, clip, context.evidence || require('./subtitle_evidence').buildSubtitleEvidence(parsed.segments));
            return require('./actor_artifact_binding').bindActorArtifacts(current);
        },
        save: async artifact => {
            writeJsonAtomic(artifact.output.metadataPath, artifact);
            if (artifact.output.copyPath && topic.writeCopyMarkdown) topic.writeCopyMarkdown(artifact.copy, artifact, artifact.output.copyPath);
        }
    });
}

function mediaIOProbe(file, ffprobe) {
    return new Promise((resolve, reject) => require('child_process').execFile(ffprobe,
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
        { windowsHide: true, shell: false, timeout: 30000, encoding: 'utf8' }, (error, stdout) => {
            if (error) return reject(error);
            try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
        }));
}

async function finishTopicStylesAndReview(results, context, io) {
    const styled = await applyStyles(results, { ...context, topic: io });
    results.splice(0, results.length, ...styled);
    if (!context.publicationActive) return;
    const finals = results.filter(result => !io.isPendingTopicResult(result));
    const reviewed = await require('./topic_automatic_publication').reviewTopicFinals(finals, {
        ...context, ffmpegTimeoutMs: context.config.ffmpegTimeoutMs
    }, io);
    finals.forEach((result, index) => { results[results.indexOf(result)] = reviewed[index]; });
}
module.exports = { applyStyles, finishTopicStylesAndReview, curateSource, windowRecheck };
