'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { writeJsonAtomic } = require('./candidate_subtitles');
const { sourceSnapshot } = require('./source_snapshot');
const { createOwnDelivery } = require('./ownDelivery.ts');
const { createLimiter } = require('./clip_pipeline');
const { trackStep } = require('./clipTelemetry.ts');
const { chronologicalResults } = require('./own_review_report');
const { saveReviewState, prepareReviewResults } = require('./own_review_state');
const { registerReviewForUpload } = require('./own_upload_registry');
const project = path.resolve(__dirname, '../../..');

function checkCampaign(result, mediaPath) {
    if (!require('../../core/media/RecordingCoverage.ts').filterCampaignCoverage([result.window], mediaPath).length) {
        throw new Error('成片范围进入已处理的活动录像，保留供复核');
    }
}

// One review list and one growing manifest. Slots store identities and receipts,
// never grants. A restored row is display-only and cannot be submitted again.
function openDelivery(context, tools) {
    const { options, outputRoot, metadata, clips, publication, buildReviewMarkdown } = context;
    const { scheduler, source, reservedWindows, boundaryTools } = tools;
    const snapshot = JSON.stringify(sourceSnapshot({ source }));
    const binding = createHash('sha256').update(JSON.stringify([snapshot, metadata.roomId, !!publication,
        ...(tools.precisionLimit ? [tools.precisionLimit] : []),
        clips.map(clip => [clip.candidateIndex, clip.start, clip.end])])).digest('hex');
    const file = path.join(outputRoot, 'DELIVERY.json');
    const checkpoint = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
    if (!checkpoint && fs.existsSync(metadata.uploadManifestPath)) {
        throw new Error('该录播已有登记清单，不能用新的逐条交付覆盖原审核记录');
    }
    const assertCurrent = row => {
        if (snapshot !== JSON.stringify(sourceSnapshot({ source }))) throw new Error('Source changed during automatic delivery');
        checkCampaign(row, options.mediaPath);
    };
    const delivery = createOwnDelivery({
        binding, count: clips.length, checkpoint, assertCurrent,
        restore(slot) {
            const relative = path.relative(fs.realpathSync(outputRoot), fs.realpathSync(slot.metadataPath));
            if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Delivery metadata outside the recording');
            const row = JSON.parse(fs.readFileSync(slot.metadataPath, 'utf8'));
            if (row.source?.mediaPath !== source.mediaPath || row.window.index !== slot.index) throw new Error('Restored source mismatch');
            assertCurrent(row);
            Object.assign(reservedWindows[slot.index - 1], { start: row.window.start, end: row.window.end });
            return row;
        },
        persist: state => writeJsonAtomic(file, state),
        register: rows => trackStep('register', () => registerReviewForUpload(metadata.reviewPath, rows, metadata, true)),
        enqueue: publication ? (rows, registry) => trackStep('enqueue', () => publication.runtime.enqueueOwnPublications(rows, registry, project)) : undefined,
        save(rows, registry, automatic) {
            if (publication) metadata.automaticPublication = automatic;
            if (registry) metadata.uploadRegistry = registry;
            saveReviewState(metadata.reviewPath, chronologicalResults(rows), metadata, buildReviewMarkdown);
        }
    });
    const reviews = createLimiter(Math.max(1, Math.min(3, Math.floor(publication?.automatic.concurrency || 2))));
    async function review(row) {
        const index = row.window.index;
        const restored = delivery.restored(index);
        if (restored) return restored;
        if (!publication) return delivery.accept(row);
        const lease = await reviews.acquire();
        try {
            assertCurrent(row);
            const peers = () => reservedWindows.flatMap((other, i) => i === index - 1 ? [] : [{
                window: { start: other.start, end: other.end }, copy: { title: other.clip.title }
            }]);
            const [final] = await trackStep('publication', () => require('./own_automatic_publication').reviewFinals([row],
                { ...publication, scheduler, boundaryTools, peers }), { index });
            if (final.window.index !== index) throw new Error('Review changed candidate index');
            // Expansions and boundary revisions can finish out of order. Recheck
            // against every reserved sibling synchronously before committing.
            if (final.publicationDecision?.action === 'auto_queue' && peers().some(({ window }) =>
                Math.min(final.window.end, window.end) - Math.max(final.window.start, window.start) > .001)) {
                final.uploadReady = false;
                final.publicationReview = { ...final.publicationReview, status: 'needs_review' };
                final.publicationDecision = { version: 1, action: 'needs_human', reasons: ['成片边界与同场保留候选重叠，暂停自动投稿'] };
                writeJsonAtomic(final.output.metadataPath, final);
            }
            Object.assign(reservedWindows[index - 1], { start: final.window.start, end: final.window.end });
            return await delivery.accept(final, row.editorialStyle?.selected === 'precision');
        } finally { lease.release(); }
    }
    return { review, restored: delivery.restored, priorStyle: delivery.priorStyle, finish: delivery.finish };
}

function ordinaryReady(context, results) {
    const { metadata, parsed, outputRoot, danmaku, tagSettings, buildReviewMarkdown, options, notify } = context;
    const rows = prepareReviewResults(results, JSON.parse(fs.readFileSync(metadata.planPath, 'utf8')), parsed, outputRoot, danmaku, tagSettings);
    saveReviewState(metadata.reviewPath, rows, metadata, buildReviewMarkdown);
    const registry = options.registerUpload === false ? null : registerReviewForUpload(metadata.reviewPath, rows, metadata);
    if (registry) metadata.uploadRegistry = registry;
    saveReviewState(metadata.reviewPath, rows, metadata, buildReviewMarkdown);
    return notify(rows, metadata).then(sent => { metadata.precisionDelivery.ordinaryNotification = sent ? 'sent' : 'not_sent'; })
        .catch(error => { metadata.precisionDelivery.ordinaryNotification = 'unknown'; console.warn(`Ordinary clips saved; notification failed: ${error.message}`); });
}

async function finishReview(production, context) {
    const { metadata, parsed, outputRoot, danmaku, tagSettings, buildReviewMarkdown, options, publication, timingRuntime, notify, audit } = context;
    const { planPath, reviewPath, delivery, clips } = production;
    let results = production.results;
    if (publication && !delivery) results = await require('./own_automatic_publication').reviewFinals(results,
        { ...publication, boundaryTools: production.boundaryTools });
    if (timingRuntime) results = timingRuntime.retainUnrecoveredTimingRows(results, options.timingRecovery);
    const reviewResults = prepareReviewResults(results, JSON.parse(fs.readFileSync(planPath, 'utf8')), parsed, outputRoot, danmaku, tagSettings);
    const residualReview = audit({ options, config: context.config, outputRoot, planPath, clips });
    if (residualReview) metadata.residualAuditPath = residualReview.outputPath;
    if (delivery) await delivery.finish(reviewResults);
    else {
        saveReviewState(reviewPath, reviewResults, metadata, buildReviewMarkdown);
        const registry = options.registerUpload === false ? null : registerReviewForUpload(reviewPath, reviewResults, metadata);
        if (registry) {
            metadata.uploadRegistry = registry;
            if (publication) {
                metadata.automaticPublication = await publication.runtime.enqueueOwnPublications(results, registry, project);
                metadata.uploadRegistry = registerReviewForUpload(reviewPath, reviewResults, metadata) || registry;
            }
        }
        saveReviewState(reviewPath, reviewResults, metadata, buildReviewMarkdown);
    }
    try { await notify(reviewResults, metadata); }
    catch (error) { console.warn(`WeChat Work notification failed, local review kept: ${error.message}`); }
    console.log(`Review list: ${reviewPath}`, `（${reviewResults.length} 条审核记录）`);
    return results;
}
module.exports = { checkCampaign, openDelivery, ordinaryReady, finishReview };
