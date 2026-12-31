'use strict';
const { attributionEnabled, buildParticipantContext } = require('./participant_context');
const { requestSelectionText } = require('./selection_request');
const { dialoguePrompt, parseDialogueEvidence } = require('./dialogue_evidence');
const { attributionRisk, buildActorReviewPacket, actorReviewPrompt, parseActorReviews,
    validateActorReview, applyActorReview } = require('./actor_review');
const { repairFeedback } = require('./actor_review_feedback');
const { actorReviewResponseFormat } = require('./actor_review_schema');

async function reviewClipActors(clips, parsed, danmaku, evidence, info, config, rootConfig, diagnostics, hooks = {}) {
    const publish = items => hooks.onBatchReviewed?.(items.map(({ clip, index }) => ({ clip, index })));
    if (!attributionEnabled(config, info.roomId)) {
        await publish(clips.map((clip, index) => ({ clip, index })));
        return clips;
    }
    const settings = config.attribution;
    const maxChars = Math.max(1024, Number(settings.maxBatchChars ?? 36000));
    const batchSize = Math.max(1, Math.min(8, Number(settings.batchSize ?? 4)));
    const maxRequests = Math.max(0, Number(settings.maxRequests ?? 12));
    const deadline = Date.now() + Math.max(0, Number(settings.maxElapsedMs ?? 1200000));
    const result = [...clips];
    const packets = [];
    const context = parsed.participantContext || buildParticipantContext(rootConfig, info, parsed, danmaku, {}, settings);
    const promptFor = packets => actorReviewPrompt(packets, context, settings);
    clips.forEach((clip, index) => {
        const risks = attributionRisk(clip, evidence, context);
        if (!risks.length) return;
        const packet = buildActorReviewPacket(clip, `c${index + 1}`, evidence, danmaku, context, { ...settings,
            precisionCitations: config.editorialStyles?.enabled === true && config.editorialStyles.mode === 'precision' });
        packets.push({ ...packet, index, risks });
    });
    // A forwarded sibling can re-enter actor review during a boundary
    // revision. Share the recording budget and retain the first batch's audit.
    const revision = Boolean(diagnostics.attribution);
    const attribution = diagnostics.attribution ||= { totalClips: clips.length, highRiskClips: packets.length,
        passed: 0, pending: 0, automaticallyRepaired: 0, requests: 0, maxRequests, events: [],
        initialBatches: 0, remainingInitialBatches: 0 };
    if (revision) attribution.rechecks = (attribution.rechecks || 0) + packets.length;
    const recordEvent = (phase, current, details) => attribution.events.push({
        phase, clipIds: current.map(packet => packet.id), ...details
    });
    const store = (packet, review, issues) => {
        const updated = applyActorReview(packet, review, issues);
        if (updated.attributionReview.status !== 'passed') {
            const fallback = require('./review_brief').fallbackChecks(packet, review, updated.attributionReview.issues);
            updated.attributionReview.humanChecks = [...updated.attributionReview.humanChecks, ...fallback];
        }
        updated.attributionReview.risks = packet.risks;
        result[packet.index] = updated;
        attribution[updated.attributionReview.status === 'passed' ? 'passed' : 'pending']++;
    };
    const forwarded = new Set();
    const publishPackets = packets => publish(packets.map(packet => ({ clip: result[packet.index], index: packet.index })));
    const processBatch = async (current, pending) => {
        if (!current.length) return;
        if (!revision) attribution.remainingInitialBatches--;
        if (Date.now() >= deadline) {
            recordEvent('actor-review', current, { status: 'unavailable', reason: 'time_budget_exhausted' });
            current.forEach(packet => store(packet, null, ['actor_review_time_budget_exhausted']));
            return;
        }
        const exhausted = attribution.requests + (revision ? attribution.remainingInitialBatches : 0) >= maxRequests;
        if (exhausted || !config.ai?.enabled || rootConfig.ai?.text?.enabled === false) {
            recordEvent('actor-review', current, { status: 'unavailable', reason: exhausted ? 'request_budget_exhausted' : 'ai_disabled' });
            current.forEach(packet => store(packet, null, ['actor_review_unavailable']));
            return;
        }
        const requestOptions = {
            primaryModel: settings.model || config.ai.model,
            reasoningEffort: settings.reasoningEffort || rootConfig.ai?.text?.daiYu?.thinking?.reasoningEffort || 'high',
            timeoutMs: Number(settings.timeoutMs ?? 600000), wordLimit: current.length * 700,
            maxTokens: Number(settings.maxTokens ?? 12000), strictEvaluation: true
        };
        const valid = packets => value => {
            try { return parseActorReviews(value, packets).every(review => !validateActorReview(review,
                packets.find(packet => packet.id === review.clipId)).length); } catch { return false; }
        };
        try {
            const firstPrompt = promptFor(current);
            const phase = `actor-review-${++attribution.requests}`;
            const response = await requestSelectionText(firstPrompt, { ...requestOptions, responseFormat: actorReviewResponseFormat(current) },
                config, rootConfig, info, phase, diagnostics, valid(current));
            const reviews = new Map(parseActorReviews(response, current).map(review => [review.clipId, review]));
            const history = new Map(current.map(packet => [packet.id, [{ phase: 'initial',
                review: reviews.get(packet.id), issues: validateActorReview(reviews.get(packet.id), packet) }]]));
            const responses = new Map(current.map(packet => [packet.id, response]));
            if (settings.dialogueEnabled === true && settings.repairAttempts !== 0 && Date.now() < deadline
                && attribution.requests + attribution.remainingInitialBatches + 1 < maxRequests) {
                const needsDialogue = current.filter(packet => {
                    const review = reviews.get(packet.id);
                    const issues = validateActorReview(review, packet);
                    const genericPerson = /(?:连麦对象|嘉宾|对方|有人|\b(?:someone|guest)\b)/iu.test(
                        [review.copy?.title, review.copy?.description].join('\n'));
                    const multipleContext = packet.risks.some(reason => /(?:multiple|copy_voice_conflict|other_person_in_context|conversational_context)/u.test(reason))
                        || context?.people?.some(person => !person.sourceHost && ['planned', 'voice_matched'].includes(person.presence));
                    const identityQuestion = /(?:说话|谁|声纹|身份|讲述|转述|插话|归属|发言|speaker|identity|narrator)/iu.test(
                        [review.reason, ...(Array.isArray(review.humanChecks) ? review.humanChecks.map(check => check?.question) : [])].join('\n'));
                    const unresolvedSpeaker = issues.some(issue => /(?:missing_speaker|unproven_narrator|unresolved_named_actor)/u.test(issue))
                        || (review.decision === 'needs_review' && identityQuestion);
                    return unresolvedSpeaker || (multipleContext && (review.decision === 'needs_review'
                        || issues.some(issue => /(?:speaker|narrator|actor|question_action)/u.test(issue))
                        || (!issues.length && genericPerson && review.claims?.some(claim => !claim.narrator || !claim.actor || !claim.target))));
                });
                if (needsDialogue.length) {
                    const prompt = dialoguePrompt(needsDialogue, context);
                    if (prompt.length <= maxChars) {
                        try {
                            const independent = await requestSelectionText(prompt, requestOptions, config, rootConfig, info,
                                `dialogue-evidence-${++attribution.requests}`, diagnostics, value => {
                                    try { parseDialogueEvidence(value, needsDialogue, context); return true; } catch { return false; }
                                });
                            parseDialogueEvidence(independent, needsDialogue, context).forEach(dialogue => {
                                const packet = needsDialogue.find(packet => packet.id === dialogue.clipId);
                                const last = independent.meta?.attempts?.at(-1) || {};
                                packet.dialogueEvidence = { ...dialogue, reviewer: { model: independent.meta?.model || last.model || null,
                                    requestId: last.requestId || null, responseId: last.responseId || null } };
                                packet.data.dialogueEvidence = packet.dialogueEvidence;
                            });
                        } catch (error) {
                            attribution.dialogueError = error.message;
                            recordEvent('dialogue-evidence', needsDialogue, { status: 'failed', error: error.message });
                        }
                    }
                }
            }
            const repair = settings.repairAttempts === 0 ? [] : current.filter(packet => {
                const review = reviews.get(packet.id);
                return validateActorReview(review, packet).length > 0
                    || packet.dialogueEvidence?.turns.some(turn => turn.supported);
            });
            const finalize = packet => {
                store(packet, reviews.get(packet.id));
                result[packet.index].attributionReview.history = history.get(packet.id);
                const used = responses.get(packet.id);
                const last = used.meta?.attempts?.at(-1) || {};
                result[packet.index].attributionReview.reviewer = { model: used.meta?.model || last.model || null,
                    provider: last.provider || null, requestId: last.requestId || null, responseId: last.responseId || null,
                    reasoningEffort: last.reasoningEffortSent || null, cacheHit: used.meta?.selectionCache?.hit === true };
            };
            if (repair.length && Date.now() < deadline && attribution.requests + attribution.remainingInitialBatches < maxRequests) {
                const repairPrompt = promptFor(repair) + '\n这是切片前的最后一次自动修订。重新读取原话并解决以下具体问题，不改变原事件；上一轮needs_review也应尝试用现有证据解决。仍缺原音或事实依据时保留needs_review并写简短humanChecks，禁止为过审猜测。\n'
                    + JSON.stringify(repair.map(packet => repairFeedback(packet, reviews.get(packet.id),
                        validateActorReview(reviews.get(packet.id), packet))));
                if (repairPrompt.length <= maxChars) {
                    // Do not hold an accepted sibling behind a separate copy repair.
                    if (hooks.onBatchReviewed && current.length > repair.length) {
                        const ready = current.filter(packet => !repair.includes(packet));
                        ready.forEach(finalize);
                        ready.forEach(packet => forwarded.add(packet.index));
                        pending.push(Promise.resolve().then(() => publishPackets(ready)).catch(error => ({ error })));
                    }
                    try {
                        const repaired = await requestSelectionText(repairPrompt, { ...requestOptions,
                            responseFormat: actorReviewResponseFormat(repair),
                            primaryModel: settings.repairModel || requestOptions.primaryModel,
                            reasoningEffort: settings.repairReasoningEffort || requestOptions.reasoningEffort }, config, rootConfig, info,
                            `actor-review-${++attribution.requests}-repair`, diagnostics, valid(repair));
                        parseActorReviews(repaired, repair).forEach(review => {
                            const packet = repair.find(packet => packet.id === review.clipId);
                            const issues = validateActorReview(review, packet);
                            history.get(packet.id).push({ phase: 'repair', review, issues });
                            // A speculative repair cannot replace an already valid first result.
                            if (issues.length && !validateActorReview(reviews.get(packet.id), packet).length) return;
                            if (!issues.length && history.get(packet.id)[0].issues.length) attribution.automaticallyRepaired++;
                            reviews.set(review.clipId, review); responses.set(review.clipId, repaired);
                        });
                    } catch (error) {
                        attribution.repairError = error.message;
                        recordEvent('actor-review-repair', repair, { status: 'failed', error: error.message });
                    }
                }
            }
            current.filter(packet => !forwarded.has(packet.index)).forEach(finalize);
        } catch (error) {
            recordEvent('actor-review', current, { status: 'failed', error: error.message });
            current.filter(packet => !forwarded.has(packet.index)).forEach(packet => store(packet, null, [`actor_review_failed:${error.message}`]));
        }
    };
    const batches = [];
    let batch = [];
    for (const packet of packets) {
        if (promptFor([packet]).length > maxChars) {
            recordEvent('actor-review', [packet], { status: 'unavailable', reason: 'evidence_exceeds_budget' });
            store(packet, null, ['actor_evidence_exceeds_budget']);
            continue;
        }
        if (batch.length && (batch.length >= batchSize || promptFor([...batch, packet]).length > maxChars)) {
            batches.push(batch);
            batch = [];
        }
        batch.push(packet);
    }
    if (batch.length) batches.push(batch);
    if (!revision) {
        attribution.remainingInitialBatches = batches.length;
        attribution.initialBatches = batches.length;
    }
    const pendingIndices = new Set(batches.flatMap(items => items.map(packet => packet.index)));
    await publish(result.flatMap((clip, index) => pendingIndices.has(index) ? [] : [{ clip, index }]));
    let next = 0;
    const concurrency = Math.max(1, Math.min(3, Math.floor(Number(settings.concurrency) || 2)));
    const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
        while (next < batches.length) {
            const current = batches[next++];
            const pending = [];
            await processBatch(current, pending);
            pending.push(Promise.resolve().then(() => publishPackets(current.filter(packet => !forwarded.has(packet.index)))));
            const settled = await Promise.allSettled(pending);
            for (const row of settled) {
                if (row.status === 'rejected') throw row.reason;
                if (row.value?.error) throw row.value.error;
            }
        }
    }));
    const failure = workers.find(row => row.status === 'rejected');
    if (failure) throw failure.reason;
    return result;
}

module.exports = { reviewClipActors };
