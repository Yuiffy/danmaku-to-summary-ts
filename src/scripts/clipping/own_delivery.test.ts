import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

jest.mock('./own_upload_registry', () => ({ registerReviewForUpload: jest.fn() }));
jest.mock('./own_automatic_publication', () => ({ reviewFinals: jest.fn() }));
const { registerReviewForUpload } = require('./own_upload_registry');
const { reviewFinals } = require('./own_automatic_publication');
const { produceOwnClips } = require('./own_production');
const { finishReview } = require('./own_delivery');

let directory: string;
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-delivery-')); });
afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
    const source = { mediaPath: path.join(directory, 'source.mp4'), srtPath: path.join(directory, 'source.srt') };
    for (const file of Object.values(source)) fs.writeFileSync(file, 'source');
    const events: string[] = [], ids = new Map<number, number>(), queued = new Set<number>();
    const clips = [{ start: 0, end: 30, title: '慢' }, { start: 40, end: 55, title: '快' }];
    const context: any = { clips, outputRoot: directory, options: { ...source }, info: { roomId: '25788785' },
        parsed: { segments: [] }, danmaku: [], evidence: { sourceSha256: 'source', cues: [] }, diagnostics: {},
        metadata: { roomId: '25788785', aiStatus: {} }, rootConfig: {}, topic: { resolveFfprobePath: () => 'ffprobe' },
        config: { streamReviewRendering: true, clipConcurrency: 2, clipResourceAdaptive: { enabled: false },
            editorialStyles: { enabled: true, mode: 'ordinary' } },
        buildReviewMarkdown: rows => rows.map(row => row.window.index).join(','),
        notify: jest.fn().mockResolvedValue(true), audit: () => null,
        publication: { automatic: { concurrency: 2 }, runtime: { automaticContextEnabled: () => true,
            enqueueOwnPublications: jest.fn(async ([row]) => {
                const index = row.window.index, id = ids.get(index)!;
                events.push('enqueue-' + index);
                queued.add(id);
                return { queuedIds: [id], results: [{ id, status: 'queued' }] };
            }) } } };
    registerReviewForUpload.mockImplementation(async (_review, rows, _metadata, append) => {
        expect(append).toBe(true);
        const createdReviewIndices: number[] = [];
        for (const { window } of rows) {
            if (!ids.has(window.index)) { createdReviewIndices.push(window.index); ids.set(window.index, 40 + ids.size); }
        }
        return { clipIdsByReviewIndex: Object.fromEntries(ids), clipIds: [...ids.values()], createdReviewIndices,
            clipStatusByReviewIndex: Object.fromEntries([...ids].map(([index, id]) => [index, queued.has(id) ? 'queued' : 'review'])) };
    });
    reviewFinals.mockImplementation(async ([row], { peers }) => {
        const index = row.window.index;
        expect(peers()).toHaveLength(1);
        events.push('review-' + index);
        const result = { ...row, automaticPublicationRequired: true, publicationReview: { status: index === 1 ? 'needs_review' : 'passed' },
            publicationDecision: { action: index === 1 ? 'needs_human' : 'auto_queue' } };
        fs.writeFileSync(result.output.metadataPath, JSON.stringify(result));
        return [result];
    });
    const hooks = { review: async (batch, options) => {
        await options.onBatchReviewed(batch.map((clip, index) => ({ clip, index })));
        return batch;
    }, stats: () => ({}), render: jest.fn(async (clip, index, execution) => {
        const output = { metadataPath: path.join(directory, index + '.json'), mediaPath: path.join(directory, index + '.mp4'),
            srtPath: path.join(directory, index + '.srt'), burnedSubtitles: true };
        const row = { source, window: { index: index + 1, ...clip }, uploadReady: true, copy: { title: clip.title }, output };
        fs.writeFileSync(output.metadataPath, JSON.stringify(row));
        fs.writeFileSync(output.mediaPath, 'video');
        fs.writeFileSync(output.srtPath, 'subtitles');
        events.push('render-' + (index + 1));
        await execution.finishMedia(false);
        return row;
    }) };
    return { context, hooks, events };
}

test('publishes the second eligible final before a delayed first baseline, then resumes without replaying', async () => {
    const { context, hooks, events } = fixture();
    const render = hooks.render.getMockImplementation()!;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const enqueue = context.publication.runtime.enqueueOwnPublications;
    const send = enqueue.getMockImplementation();
    let partial: any;
    enqueue.mockImplementation(async (...args) => {
        partial = json('REVIEW_STATE.json');
        const response = await send(...args);
        release();
        return response;
    });
    hooks.render.mockImplementation(async (clip, index, execution) => {
        if (index === 0) await delayed;
        return render(clip, index, execution);
    });
    const timeout = setTimeout(release, 3000);
    try {
        const production = await produceOwnClips(context, hooks);
        await finishReview(production, context);
        expect(events).toEqual(['render-2', 'review-2', 'enqueue-2', 'render-1', 'review-1']);
        expect(partial.entries).toEqual([{ reviewIndex: 2, metadataPath: path.join(directory, '1.json') }]);
        expect(partial.metadata.automaticPublication.unknownIds).toEqual([40]);
        expect(partial.metadata.deliveryStartedAt).toBe(json('PLAN_PROGRESS.json').startedAt);
        const complete = json('REVIEW_STATE.json');
        expect(complete.entries.map(row => row.reviewIndex)).toEqual([1, 2]);
        expect(complete.metadata.uploadRegistry.clipIdsByReviewIndex).toEqual({ 1: 41, 2: 40 });
        expect(complete.metadata.automaticPublication.queuedIds).toEqual([40]);
        expect(context.notify).toHaveBeenCalledTimes(1);
        const resumed = await produceOwnClips(context, hooks);
        await finishReview(resumed, context);
        expect(hooks.render).toHaveBeenCalledTimes(2);
        expect(reviewFinals).toHaveBeenCalledTimes(2);
        expect(enqueue).toHaveBeenCalledTimes(1);
        fs.appendFileSync(context.options.srtPath, 'changed');
        await expect(produceOwnClips(context, hooks)).rejects.toThrow(/source or selected windows changed/);
        expect(enqueue).toHaveBeenCalledTimes(1);
    } finally { clearTimeout(timeout); release(); }
});

test('ranks all baselines for a binding quota, registers the unselected version during precision, and resumes once', async () => {
    const { context, hooks, events } = fixture();
    context.config.editorialStyles = { enabled: true, mode: 'precision', requirePrecision: true, precisionConcurrency: 1 };
    context.config.precisionMaxClips = 1;
    const render = hooks.render.getMockImplementation()!;
    hooks.render.mockImplementation(async (clip, index, execution) => ({
        ...await render(clip, index, execution), publication: { score: index === 1 ? 99 : 94 }
    }));
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const register = registerReviewForUpload.getMockImplementation();
    registerReviewForUpload.mockImplementation(async (...args) => {
        const receipt = await register(...args);
        events.push('register-' + args[1].length);
        release();
        return receipt;
    });
    const enhance = jest.spyOn(require('./creative_runner'), 'runCreativeEnhancement').mockImplementation(async (row: any) => {
        await ready;
        events.push('precision-' + row.window.index);
        return { ...row, creativeResult: { status: 'edited' } };
    });
    const timeout = setTimeout(release, 3000);
    try {
        const production = await produceOwnClips(context, hooks);
        await finishReview(production, context);
        expect(events.indexOf('register-1')).toBeGreaterThan(-1);
        expect(events.indexOf('precision-2')).toBeGreaterThan(events.indexOf('register-1'));
        expect(production.results[0]).toMatchObject({ uploadReady: false, editorialStyle: { selected: 'ordinary' } });
        expect(production.results[1]).toMatchObject({ editorialStyle: { selected: 'precision' } });
        expect(context.publication.runtime.enqueueOwnPublications).toHaveBeenCalledTimes(1);
        const resumed = await produceOwnClips(context, hooks);
        await finishReview(resumed, context);
        expect(enhance).toHaveBeenCalledTimes(1);
        expect(reviewFinals).toHaveBeenCalledTimes(2);
        expect(context.publication.runtime.enqueueOwnPublications).toHaveBeenCalledTimes(1);
    } finally { clearTimeout(timeout); release(); }
});

test('background rooms without publication permission register partial reviews and never enqueue', async () => {
    const { context, hooks } = fixture();
    const send = context.publication.runtime.enqueueOwnPublications;
    delete context.publication;
    context.options.incrementalRegistration = true;
    const steps: string[] = [];
    const production = await require('./clipTelemetry.ts').trackStage('own', activity => {
        if (activity.current) steps.push(activity.current.phase);
    }, () => produceOwnClips(context, hooks));
    expect(steps).toContain('baseline');
    expect(steps).not.toContain('precision');
    expect(production.results.map(row => row.style)).toEqual(['ordinary', 'ordinary']);
    expect(registerReviewForUpload.mock.calls[0][1]).toHaveLength(1);
    await finishReview(production, context);
    expect(send).not.toHaveBeenCalled();
    expect(reviewFinals).not.toHaveBeenCalled();
    expect(json('REVIEW_STATE.json').metadata.automaticPublication).toBeUndefined();
    expect(json('REVIEW_STATE.json').entries).toHaveLength(2);
});

test('starting incremental registration cannot replace a pre-existing review without matching receipts', async () => {
    const { context, hooks } = fixture();
    fs.writeFileSync(path.join(directory, 'UPLOAD_MANIFEST.json'), '{"old":true}');
    await expect(produceOwnClips(context, hooks)).rejects.toThrow('已有登记清单');
    expect(hooks.render).not.toHaveBeenCalled();
    expect(json('UPLOAD_MANIFEST.json')).toEqual({ old: true });
});
