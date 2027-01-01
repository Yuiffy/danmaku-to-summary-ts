'use strict';
const { withSelectionCache } = require('./selection_cache');
const { parseClipResponse, resolveEvidenceBoundaries, linkClipEvidence } = require('./subtitle_evidence');
const { summarizeTextAttempts, hasIncompleteTextGeneration } = require('../text_attempt_diagnostics');
const path = require('path');

function recordSelectionDiagnostic(diagnostics, context, result = null, error = null) {
    if (!diagnostics) return;
    const rawAttempts = error?.attempts || [...(result?.meta?.retryAttempts || []), ...(result?.meta?.attempts || [])];
    const attempts = Array.isArray(rawAttempts) ? rawAttempts : [];
    const last = attempts.at(-1) || {};
    const cacheHit = result?.meta?.selectionCache?.hit === true;
    const joinedFailure = error?.selectionCache?.joined === true;
    const reused = cacheHit || joinedFailure || error?.selectionCache?.hit === true;
    const originalUsage = summarizeTextAttempts(attempts);
    const zero = reused ? Object.fromEntries(Object.keys(originalUsage.knownUsage).map(field => [field, 0])) : null;
    const usage = reused ? { ...zero, knownUsage: zero, usageUnknown: false, attemptCount: 0, requestCount: 0 } : originalUsage;
    diagnostics.requests ||= [];
    diagnostics.requests.push({ ...context, ...usage, status: error ? 'failure' : 'success', cacheHit,
        ...(joinedFailure ? { joinedRequest: true, joinedGenerationId: error?.selectionCache?.generationId || null } : {}),
        model: result?.meta?.model || last.model || context.model || null,
        provider: last.provider || context.provider, apiModeUsed: last.apiModeUsed || null,
        requestId: reused ? null : last.requestId || null, responseId: reused ? null : last.responseId || null,
        reasoningEffortSent: last.reasoningEffortSent || null, responseModel: last.responseModel || null,
        attempts: reused ? [] : attempts,
        ...(error ? { error: String(error.message || error).slice(0, 300) } : {}),
        ...(reused ? { reusedGeneration: { ...originalUsage, attempts,
            requestId: last.requestId || null, responseId: last.responseId || null } } : {}) });
}

async function requestSelectionText(prompt, requestOptions, config, rootConfig, info, phase, diagnostics, validate) {
    return require('./clipTelemetry.ts').trackRequest(phase, () =>
        require('../workflow-runtime').loadWorkflow('ai/usage').withUsagePhase(phase, () =>
            requestSelectionTextInPhase(prompt, requestOptions, config, rootConfig, info, phase, diagnostics, validate)));
}

async function requestSelectionTextInPhase(prompt, requestOptions, config, rootConfig, info, phase, diagnostics, validate) {
    if (phase.startsWith('topic_preflight_')) {
        prompt = require('./preflightPacking.ts').packPreflightPrompt(prompt);
    }
    const key = requestOptions.structuredOutputKey || (phase.startsWith('actor-review-') ? 'reviews' : phase.startsWith('dialogue-evidence-') ? 'windows'
        : phase === 'global-rank' ? 'decisions' : 'clips');
    requestOptions = { ...requestOptions, structuredOutputKey: key, requestPhase: phase,
        ...(info?.selectionCacheDirectory ? { responseDiagnosticsDirectory: path.join(info.selectionCacheDirectory, 'rejected-responses') } : {}) };
    const stageName = phase.startsWith('recall-') ? 'recall' : phase.startsWith('actor-review-') ? 'actorReview'
        : phase.startsWith('dialogue-evidence-') ? 'dialogueEvidence' : phase.startsWith('detail-') ? 'detail' : 'rerank';
    const editorial = config.ai?.rankThenEdit;
    const pinned = editorial?.enabled && editorial.model && !phase.endsWith('-boundary-review')
        && (/^global-rank(?:$|-quota-correction$)|^detail-|^(?:source|final)-boundary-repair/u.test(phase));
    if (pinned) {
        const repair = /(?:topic|boundary)-repair$/u.test(phase) && (['gpt-6-luna', 'gpt-6.2-sol'].includes(editorial.repairModel)
            || (editorial.repairModel === 'gpt-6.3-astra' && process.env.CLIP_ASTRA !== '0'));
        requestOptions = { ...requestOptions, primaryModel: repair ? editorial.repairModel : editorial.model, apiMode: 'responses',
            reasoningEffort: repair && phase.startsWith('detail-') && editorial.detailBoundaryEffort
                ? editorial.detailBoundaryEffort : editorial.reasoningEffort, strictEvaluation: true };
    }
    const retry = { ...config.ai?.retry, ...config.ai?.retryByStage?.[stageName], ...requestOptions.retry };
    requestOptions = { ...requestOptions, ...(Object.keys(retry).length ? { retry } : {}) };
    const stage = config.ai?.stages?.[stageName];
    if (stage && !pinned && !requestOptions.modelProfile && require('./enhancement_runner').enhancementEnabled({ enabled: true, roomIds: config.ai.stageRoomIds }, info?.roomId)) {
        const started = Date.now();
        try {
            const result = await require('./enhancement_runner').requestStage({ ...stage, retry: { ...retry, ...stage.retry } }, config.ai.stageBudget,
                { ...info, outputContract: { key, type: 'records' } }, phase, prompt, requestOptions.images || []);
            recordSelectionDiagnostic(diagnostics, { phase, elapsedMs: Date.now() - started, provider: stage.provider, model: stage.model }, result);
            return result;
        } catch (error) {
            recordSelectionDiagnostic(diagnostics, { phase, elapsedMs: Date.now() - started, provider: stage.provider, model: stage.model }, null, error);
            throw error;
        }
    }
    const generator = require('../ai_text_generator');
    const provider = pinned || requestOptions.modelProfile ? 'daiYu' : config.ai?.provider || rootConfig.ai?.text?.provider || 'gemini';
    const textConfig = rootConfig.ai?.text || {};
    const profiles = require('../workflow-runtime').loadWorkflow('text/profiles');
    const profile = provider === 'daiYu' ? profiles.selectTextProfile(rootConfig, requestOptions) : undefined;
    const settings = name => {
        const { apiKey, proxy, retry, transientMaxAttempts, transientRetryDelayMs, ...rest } = textConfig[name] || {};
        return rest;
    };
    const startedAt = Date.now();
    // Routing and transport retry limits do not change verified model output.
    const { staticPromptCachePrefix, daiYuTransientMaxAttempts, retry: retryPolicy, transientMaxAttempts, transientRetryDelayMs,
        responseDiagnosticsDirectory, requestPhase, structuredOutputKey, ...semanticRequestOptions } = requestOptions;
    const record = (result, error = null) => recordSelectionDiagnostic(diagnostics,
        { phase, promptChars: prompt.length, elapsedMs: Date.now() - startedAt, provider, model: requestOptions.primaryModel }, result, error);
    let result;
    const generate = () => {
        const call = options => provider === 'tuZi' ? generator.generateTextWithTuZi(prompt, options)
            : provider === 'daiYu' ? generator.generateTextWithDaiYu(prompt, options)
                : generator.generateTextWithGemini(prompt, { wordLimit: options.wordLimit });
        if (!requestOptions.strictEvaluation || !Object.keys(retry).length) return call(requestOptions);
        const { resolveRetryPolicy } = require('../workflow-runtime').loadWorkflow('text/response');
        const deadlineAt = requestOptions.deadlineAt || Date.now() + (requestOptions.timeoutMs || 600000);
        return require('../text/request_transport').strictGenerationWithRetry(() => call({ ...requestOptions, deadlineAt }),
            resolveRetryPolicy(retry), { deadlineAt, onRetry: (_error, event) => console.warn(`[TEXT_RETRY] ${JSON.stringify({ phase, ...event })}`) });
    };
    try {
        result = await withSelectionCache({
            directory: config.ai?.selectionCacheEnabled === false ? null : info?.selectionCacheDirectory,
            phase, prompt,
            signature: { provider, requestProtocolVersion: generator.TEXT_REQUEST_PROTOCOL_VERSION || 1,
                requestOptions: semanticRequestOptions, daiYu: settings('daiYu'), tuZi: settings('tuZi'), gemini: settings('gemini'),
                ...(profile ? { modelProfile: profile, modelProfileRoutes: profiles.resolveTextProfile(rootConfig, profile),
                    zai: settings('zai'), deepSeek: settings('deepSeek') } : {}) },
            validate
        }, generate);
        if (hasIncompleteTextGeneration(result?.meta)) {
            throw Object.assign(new Error('Text generation did not complete'), { attempts: result.meta?.attempts || [],
                selectionCache: result.meta?.selectionCache });
        }
    } catch (error) {
        record(null, error);
        throw error;
    }
    record(result);
    return result;
}

function validSelectionResponse(result, evidence, candidateIds = null, config = {}, allowedCueIds = null, danmaku = [], allowedDanmakuIds = new Set()) {
    try {
        return parseClipResponse(result.text).every(clip => {
            if (candidateIds && !candidateIds.has(String(clip.candidateIndex))) return false;
            const bounds = resolveEvidenceBoundaries(clip, evidence);
            if (!bounds) return false;
            if (allowedCueIds && (!allowedCueIds.has(bounds.startCueId) || !allowedCueIds.has(bounds.endCueId))) return false;
            if (!Number.isFinite(bounds.start) || !Number.isFinite(bounds.end) || bounds.start < 0 || bounds.end <= bounds.start) return false;
            const label = clip.event || clip.title;
            if (typeof label !== 'string' || !label.trim()) return false;
            const linked = linkClipEvidence(clip, bounds, evidence, danmaku, { cueIds: allowedCueIds, danmakuIds: allowedDanmakuIds });
            return !linked.issues.some(issue => /^(?:unknown_|unseen_|subtitle_outside_clip|danmaku_outside_clip)/u.test(issue));
        });
    } catch { return false; }
}

module.exports = { requestSelectionText, validSelectionResponse, recordSelectionDiagnostic };
