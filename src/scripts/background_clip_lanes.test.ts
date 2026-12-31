import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runArchiveWorker } from './background_clip_lanes';
const queue = require('./background_clip_queue');
const runner = require('./background_clip_runner');
const loader = require('./config-loader');

let directory: string;
const settings = () => ({ directory, pollMs: 100, idleGraceMs: 0 });
function enqueue(jobId: string) {
    const payloadPath = path.join(directory, jobId + '.json');
    fs.writeFileSync(payloadPath, JSON.stringify({ originalMediaPath: jobId + '.flv', roomId: '0', srtPath: 'missing.srt' }));
    return queue.enqueueJob({ jobId, payloadPath }, settings());
}
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-lanes-')); });
afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
});

test('a slow archive cannot hold the next highlight, each lane remains serial and receipts keep their IDs', async () => {
    enqueue('001'); enqueue('002'); enqueue('003');
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const archiveWorker = jest.fn(async entry => {
        events.push('archive-' + entry.jobId);
        if (entry.jobId === '001') await gate;
        events.push('done-' + entry.jobId);
    });
    const result = await queue.runQueueWorker(settings(), async entry => {
        events.push('main-' + entry.jobId);
        if (entry.jobId === '003') release();
        return { archiveContinuation: { retainSource: true }, config: { private: 'never-on-disk' } };
    }, { archiveWorker, log: () => {} });
    expect(events.indexOf('archive-001')).toBeLessThan(events.indexOf('main-003'));
    expect(events.indexOf('main-003')).toBeLessThan(events.indexOf('done-001'));
    expect(events.indexOf('archive-002')).toBeGreaterThan(events.indexOf('done-001'));
    expect(result).toMatchObject({ processed: 3, remaining: 0 });
    for (const id of ['001', '002', '003']) {
        const receipt = fs.readFileSync(path.join(directory, id + '.done.json'), 'utf8');
        expect(receipt).not.toContain('never-on-disk');
        expect(JSON.parse(receipt)).toMatchObject({ jobId: id, lane: 'archive' });
    }
});

test('a recovered archive keeps its lane and backoff, without re-running the foreground', async () => {
    const job = enqueue('resume');
    fs.renameSync(job.pendingPath, job.pendingPath.replace('.pending.', '.working.'));
    fs.writeFileSync(job.pendingPath.replace('.pending.', '.working.'), JSON.stringify({
        ...job, lane: 'archive', archiveContinuation: { retainSource: true }
    }));
    const foreground = jest.fn(), archiveWorker = jest.fn(async () => { throw new Error('temporary'); });
    await queue.runQueueWorker(settings(), foreground, { archiveWorker, log: () => {} });
    expect(foreground).not.toHaveBeenCalled();
    expect(archiveWorker).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(job.pendingPath, 'utf8'))).toMatchObject({ lane: 'archive', status: 'pending', attempts: 1 });
});

test('a real isolated archive thread resumes disabled stages, retains source and never repeats highlights', async () => {
    const job = enqueue('source');
    const source = path.join(directory, 'original.flv');
    fs.writeFileSync(source, 'evidence');
    fs.writeFileSync(job.payloadPath, JSON.stringify({ originalMediaPath: source, roomId: '0', videoPathToDelete: source }));
    const config = { clipTopics: { enabled: false }, ownStreamClips: { enabled: false } };
    jest.spyOn(loader, 'getConfig').mockReturnValue(config);
    const result = await runner.runBackgroundClipsFromPayload(job.payloadPath, undefined, { deferArchives: true });
    const state = () => JSON.parse(fs.readFileSync(job.payloadPath + '.progress.json', 'utf8'));
    expect(state()).toMatchObject({ status: 'archive_pending', completed: { topics: [], own: [] } });
    expect(result.archiveContinuation.retainSource).toBe(false);
    await runArchiveWorker(require.resolve('./background_clip_runner'), {
        ...job, archiveContinuation: { ...result.archiveContinuation, retainSource: true }
    }, config);
    expect(state()).toMatchObject({ status: 'completed', pid: process.pid, completed: {
        topics: [], own: [], songs: { status: 'disabled' }, games: { status: 'disabled' }, watch: { status: 'disabled' }
    } });
    expect(fs.readFileSync(source, 'utf8')).toBe('evidence');
}, 30000);

test.each(['topics', 'own'])('Web review retains the original for a later Codex edit even on a legacy %s retry', async stage => {
    const job = enqueue(stage);
    const source = path.join(directory, 'original.flv');
    fs.writeFileSync(source, 'evidence');
    fs.writeFileSync(job.payloadPath, JSON.stringify({ originalMediaPath: source, roomId: '0', videoPathToDelete: source }));
    const review = { enabled: true, editorialStyles: { enabled: true, mode: 'ordinary' }, automaticPublication: { mode: 'off' } };
    const config = { clipTopics: review, ownStreamClips: review };
    const completed = { topics: [], own: [], [stage]: [{ style: 'ordinary', uploadReady: true }] };
    fs.writeFileSync(job.payloadPath + '.progress.json', JSON.stringify({ version: 1, status: 'running', completed }));
    const result = await runner.runBackgroundClipsFromPayload(job.payloadPath, undefined, { deferArchives: true, config });
    expect(result.archiveContinuation.retainSource).toBe(true);
    // An older archive continuation can still carry the previous deletion decision.
    await runner.runBackgroundClipsFromPayload(job.payloadPath, undefined, { archiveContinuation: { retainSource: false }, config });
    expect(fs.readFileSync(source, 'utf8')).toBe('evidence');
});

test('a lost archive prerequisite fails closed and never deletes media', async () => {
    const job = enqueue('missing');
    await expect(runner.runBackgroundClipsFromPayload(job.payloadPath, undefined, {
        archiveContinuation: { retainSource: true }, config: {}
    })).rejects.toThrow('Missing completed highlight receipts');
});

test('distinct payloads on the same original cannot render and archive simultaneously', async () => {
    const first = enqueue('001'), second = enqueue('002');
    fs.copyFileSync(first.payloadPath, second.payloadPath);
    let active = 0, peak = 0;
    const run = async () => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
    };
    const result = await queue.runQueueWorker(settings(), async () => {
        await run();
        return { archiveContinuation: { retainSource: true } };
    }, { log: () => {}, archiveWorker: run });
    expect(result.processed).toBe(2);
    expect(peak).toBe(1);
});
