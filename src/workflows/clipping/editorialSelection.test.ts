import { applyEditorialChoices, chooseOpManifest, parseStyleChoices, StyleCandidate } from './editorialSelection';

test('OP pool uses equal intervals and preserves explicit legacy manifests', () => {
    const settings = { opManifest: 'legacy.json', opManifests: ['sad.json', 'watch.json'] };
    for (const sample of [0, .25, .49999]) expect(chooseOpManifest(settings, () => sample)).toBe('sad.json');
    for (const sample of [.5, .75, .99999]) expect(chooseOpManifest(settings, () => sample)).toBe('watch.json');
    expect(chooseOpManifest({ opManifest: 'legacy.json' })).toBe('legacy.json');
    expect(chooseOpManifest({})).toBe('public/branding/shikamochi/OP.json');
    expect(chooseOpManifest({ opManifests: ['single.json'] }, () => .9)).toBe('single.json');
    for (const pool of [[], [''], ['a', 'a']]) expect(() => chooseOpManifest({ opManifests: pool })).toThrow(/opManifests/);
    for (const sample of [-1, 1, NaN]) expect(() => chooseOpManifest(settings, () => sample)).toThrow(/sample/);
});
const candidate: StyleCandidate = { id: 1, title: '完整对话', duration: 30,
    subtitles: [{ start: 0, end: 3, text: '起因' }, { start: 8, end: 11, text: '看点' }],
    binding: { baselineMediaSha256: 'original-media' } };
const plan = { version: 1, highlights: [{ start: 8, end: 11 }], reason: '完整反应', repetition: 'auto' };
function fixture() {
    const artifact: Record<string, any> = { uploadReady: true, window: { start: 100, end: 130, duration: 30 },
        output: { burnedSubtitles: true }, aiReview: { status: 'ready' } };
    const io = { candidate: jest.fn(async () => candidate),
        request: jest.fn(async () => JSON.stringify({ choices: [{ id: 1, style: 'highlight_first', reason: '反应强', plan }] })),
        highlight: jest.fn(async (row, p) => ({ ...row, editorialTimeline: { plan: p }, qaRequired: true, qaResult: { status: 'pending' } })),
        precision: jest.fn(async row => ({ ...row, creativeResult: { status: 'edited' } })), save: jest.fn(async () => {}) };
    return { artifact, io };
}
test('auto routes a valid hook with pre-request bindings and requires fresh QA', async () => {
    const f = fixture();
    const [result] = await applyEditorialChoices([f.artifact], { enabled: true, mode: 'auto' }, f.io);
    expect(result).toMatchObject({ style: 'highlight_first', qaRequired: true, qaResult: { status: 'pending' },
        editorialStyle: { selected: 'highlight_first', status: 'completed' },
        editorialTimeline: { plan: { baselineMediaSha256: 'original-media' } } });
    expect(f.io.precision).not.toHaveBeenCalled();
    expect(f.io.request.mock.calls[0][0]).toContain('不要强行凑齐三种');
});
test.each(['ordinary', 'precision'] as const)('fixed %s bypasses mode classification', async mode => {
    const f = fixture();
    const [result] = await applyEditorialChoices([f.artifact], { enabled: true, mode }, f.io);
    expect(result.style).toBe(mode); expect(f.io.request).not.toHaveBeenCalled();
    expect(f.io.precision).toHaveBeenCalledTimes(mode === 'precision' ? 1 : 0);
});
test.each(['provider', 'split-sentence', 'render', 'precision-fallback'])('%s retains the ordinary artifact with an honest failure', async kind => {
    const f = fixture();
    if (kind === 'provider') f.io.request.mockRejectedValue(new Error('unavailable'));
    if (kind === 'split-sentence') f.io.request.mockResolvedValue(JSON.stringify({ choices: [{ id: 1, style: 'highlight_first', reason: 'hook',
        plan: { ...plan, highlights: [{ start: 9, end: 11 }] } }] }));
    if (kind === 'render') f.io.highlight.mockRejectedValue(new Error('encoder'));
    if (kind === 'precision-fallback') f.io.precision.mockImplementation(async row => ({ ...row, creativeResult: { status: 'kept_original', reason: 'QA failed' } }));
    const [result] = await applyEditorialChoices([f.artifact], { enabled: true, mode: kind === 'precision-fallback' ? 'precision' : 'auto' }, f.io);
    expect(result).toMatchObject({ style: 'ordinary', window: f.artifact.window, editorialStyle: { status: 'kept_original' } });
    expect(result.editorialStyle.failure).toBeTruthy();
    expect(f.artifact.editorialStyle).toBeUndefined();
});
test.each(['off', 'held', 'failed', 'public-copy'])('%s never starts style work', async kind => {
    const f = fixture();
    if (kind === 'held') f.artifact.preRenderHold = true;
    if (kind === 'failed') f.artifact.output.mediaError = 'failed';
    if (kind === 'public-copy') f.artifact.publicCopyPending = true;
    const result = await applyEditorialChoices([f.artifact], { enabled: kind !== 'off' }, f.io);
    expect(result[0]).toBe(f.artifact); expect(f.io.request).not.toHaveBeenCalled(); expect(f.io.save).not.toHaveBeenCalled();
});
test('duplicate IDs, missing assignments and forced-mode contradictions are rejected', () => {
    expect(() => parseStyleChoices('{"choices":[]}', [candidate])).toThrow();
    const row = { id: 1, style: 'ordinary', reason: '紧凑' };
    expect(() => parseStyleChoices(JSON.stringify({ choices: [row, row] }), [candidate, { ...candidate, id: 2 }])).toThrow();
    expect(() => parseStyleChoices(JSON.stringify({ choices: [row] }), [candidate], 'precision')).toThrow();
});

test('required precision failure holds automatic publication but keeps the ordinary media for manual review', async () => {
    const f = fixture();
    f.artifact.output.mediaPath = 'ordinary.mp4';
    f.artifact.publicationReview = { status: 'passed' };
    f.io.precision.mockRejectedValue(new Error('encoder failed'));
    const [result] = await applyEditorialChoices([f.artifact], { enabled: true, mode: 'precision', requirePrecision: true }, f.io);
    expect(result).toMatchObject({ uploadReady: false, precisionRequired: true, style: 'ordinary',
        output: { mediaPath: 'ordinary.mp4', burnedSubtitles: true }, publicationDecision: { action: 'needs_human' } });
    expect(result.publicationReview).toBeUndefined();
    expect(f.io.save).toHaveBeenCalledWith(result);
});

test('precision quota selects the three best eligible baselines, preserving review order and the manual overflow', async () => {
    const f = fixture();
    const artifacts = [90, 99, 97, 96, 95].map((score, index) => ({ ...f.artifact, index, publication: { score },
        preRenderHold: index === 1, publicationReview: { status: 'passed' } }));
    const results = await applyEditorialChoices(artifacts,
        { enabled: true, mode: 'precision', requirePrecision: true, precisionMaxClips: 3 }, f.io);
    expect(f.io.precision.mock.calls.map(([row]) => row.index)).toEqual([2, 3, 4]);
    expect(results.map(row => row.index)).toEqual([0, 1, 2, 3, 4]);
    expect(results[0]).toMatchObject({ style: 'ordinary', uploadReady: false, precisionRequired: true,
        publicationDecision: { action: 'needs_human', reasons: [expect.stringContaining('精切名额以外')] } });
    expect(results[0].publicationReview).toBeUndefined();
    expect(results[1]).toBe(artifacts[1]);
    expect(results.slice(2).every(row => row.style === 'precision')).toBe(true);
});

test('two precision jobs start by priority, free slots refill immediately, review IDs and failures stay local', async () => {
    const f = fixture(), saved: number[] = [], started: number[] = [];
    const rows = [90, 99, 97, 96, 95].map((score, index) => ({ ...f.artifact, index, publication: { score } }));
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const result = await applyEditorialChoices(rows,
        { enabled: true, mode: 'precision', precisionConcurrency: 2, precisionMaxClips: 3, requirePrecision: true }, {
            ...f.io, precision: async row => {
                started.push(row.index);
                if (row.index === 1) await slow;
                if (row.index === 2) throw new Error('clip-specific failure');
                if (row.index === 3) release();
                return { ...row, creativeResult: { status: 'edited' } };
            },
            save: async row => { saved.push(row.index); }
        });
    expect(started).toEqual([1, 2, 3]);
    expect(saved[0]).toBe(2);
    expect(saved.slice().sort()).toEqual([0, 1, 2, 3, 4]);
    expect(result.map(row => row.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.map(row => row.uploadReady)).toEqual([false, true, false, true, false]);
    expect(result[2].editorialStyle.failure).toBe('clip-specific failure');
});

test('a failed metadata write drains other active precision work before returning an error', async () => {
    const f = fixture(), finished: number[] = [];
    const rows = [0, 1, 2].map(index => ({ ...f.artifact, index }));
    await expect(applyEditorialChoices(rows, { enabled: true, mode: 'precision', precisionConcurrency: 2 }, {
        ...f.io, save: async row => {
            if (row.index === 0) throw new Error('write failed');
            await new Promise(resolve => setImmediate(resolve));
            finished.push(row.index);
        }
    })).rejects.toThrow('write failed');
    expect(finished).toEqual([1]);
    expect(f.io.precision).toHaveBeenCalledTimes(2);
});

test.each([0, 1.5, 4])('rejects invalid precision concurrency %s before any work', async precisionConcurrency => {
    const f = fixture();
    await expect(applyEditorialChoices([f.artifact], { enabled: true, mode: 'precision', precisionConcurrency }, f.io))
        .rejects.toThrow('precisionConcurrency');
    expect(f.io.precision).not.toHaveBeenCalled();
});
test('automatic precision can reference an actual preceding question but cannot invent or duplicate one', () => {
    const c = { ...candidate, precedingAudience: [{ time: 90.12, text: '喜欢什么题材？' }] };
    const row = { id: 1, style: 'precision', reason: '补提问再接回答', contextDanmakuAt: 90.12 };
    expect(parseStyleChoices(JSON.stringify({ choices: [row] }), [c])[0].contextDanmakuAt).toBe(90.12);
    for (const change of [{ contextDanmakuAt: 90.5 }, { style: 'ordinary' }])
        expect(() => parseStyleChoices(JSON.stringify({ choices: [{ ...row, ...change }] }), [c])).toThrow(/Context/);
});

test('partial recovery reserves consumed precision slots and never reprocesses a prior final', async () => {
    const f = fixture(), seen: number[] = [];
    const rows = [94, 97, 99, 95].map((score, index) => ({
        ...f.artifact, index, publication: { score }, preRenderHold: index === 3
    }));
    const results = await applyEditorialChoices(rows,
        { enabled: true, mode: 'precision', precisionMaxClips: 2, requirePrecision: true }, {
            ...f.io, priorStyle: row => row.index === 0 ? 'precision' : undefined,
            finalize: async row => { seen.push(row.index); return { ...row, finalized: true }; }
        });
    expect(results[0]).toBe(rows[0]);
    expect(f.io.precision.mock.calls.map(([row]) => row.index)).toEqual([2]);
    expect(seen.sort()).toEqual([1, 2, 3]);
    expect(results[1]).toMatchObject({ uploadReady: false, finalized: true });
    expect(results[3]).toMatchObject({ preRenderHold: true, finalized: true });
});
