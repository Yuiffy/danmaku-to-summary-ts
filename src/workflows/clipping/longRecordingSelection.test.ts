import { longRecordingBudget, preferQuietAngles, selectLongRecordingCandidates } from './longRecordingSelection';

test('long recordings expand the ranking and detail budgets within a fixed bound', () => {
    expect(longRecordingBudget(7200, 28, 8)).toBeNull();
    expect(longRecordingBudget(Number.NaN, 28, 8)).toBeNull();
    expect(longRecordingBudget(26865.883, 28, 8)).toEqual({
        segmentCount: 4, segmentSeconds: 7200, candidateLimit: 46, detailLimit: 14
    });
    expect(longRecordingBudget(86400, 28, 8)).toMatchObject({ candidateLimit: 52, detailLimit: 16 });
});

test('strong candidates from quieter segments survive the global cutoff without duplicating windows', () => {
    const candidate = (start: number) => ({ start, end: start + 30 });
    const early = Array.from({ length: 60 }, (_, index) => candidate(index * 60));
    const crossBoundary = { start: 7190, end: 7230 };
    const late = [candidate(15000), candidate(15100), candidate(24000)];
    const ranked = [...early, crossBoundary, ...late];
    const budget = longRecordingBudget(26865.883, 28, 8)!;
    const result = selectLongRecordingCandidates(ranked, budget);
    expect(result.candidates).toEqual([...early.slice(0, 42), crossBoundary, ...late]);
    expect(result.segments).toEqual([
        { index: 0, available: 60, reserved: 6, selected: 42 },
        { index: 1, available: 1, reserved: 1, selected: 1 },
        { index: 2, available: 2, reserved: 2, selected: 2 },
        { index: 3, available: 1, reserved: 1, selected: 1 }
    ]);
});

test('sparse recordings retain all candidates without a segment quota', () => {
    const ranked = [{ start: 40, end: 70 }, { start: 14400, end: 14430 }];
    const result = selectLongRecordingCandidates(ranked, longRecordingBudget(21600, 28, 8)!);
    expect(result.candidates).toEqual(ranked);
    expect(result.segments.map(segment => segment.index)).toEqual([0, 2]);
});

function signal(index: number, score: number, start = index * 60) {
    return { start, end: start + 30, recallScore: score, modelScore: 0, sourceCandidateIndices: [String(index)], recallSources: ['local_signals'] };
}
function observation(index: number, score = 86, start = index * 60) {
    return { ...signal(index, score, start), modelScore: score, recallSources: ['model_chunked'],
        viewingAngles: [{ hook: '刚刚自夸就失败', evidenceCueIds: ['G2', 'G3'], start, end: start + 12 }] };
}

test('quiet angles replace at most a tenth of comparable signals and keep every review score untouched', () => {
    const selected = Array.from({ length: 10 }, (_, index) => signal(index, 99 - index));
    const quiet = observation(11), next = observation(12);
    const ranked = [...selected, quiet, next];
    const before = structuredClone(ranked);
    expect(preferQuietAngles(ranked, selected)).toEqual({
        candidates: [...selected.slice(0, 9), quiet], swaps: [{ admitted: ['11'], displaced: ['9'] }]
    });
    expect(ranked).toEqual(before);
    expect(preferQuietAngles(ranked, ranked).swaps).toEqual([]);
});

test('quiet preferences preserve time coverage, explicit requests, corroboration and stronger evidence', () => {
    const selected = [
        ...Array.from({ length: 6 }, (_, index) => signal(index, 100)),
        { ...signal(6, 91), clipIntent: { signals: [{}] } },
        { ...signal(7, 90), scoreComponents: { intent: 100 } },
        { ...signal(8, 90), recallSources: ['local_signals', 'model_chunked'] },
        signal(9, 89, 8000)
    ];
    const budget = longRecordingBudget(10000, 4, 1)!;
    const quiet = observation(11);
    expect(preferQuietAngles([...selected, quiet], selected, budget).swaps).toEqual([]);
    const late = observation(12, 85, 9000);
    expect(preferQuietAngles([...selected, quiet, late], selected, budget).swaps)
        .toEqual([{ admitted: ['12'], displaced: ['9'] }]);
    for (const candidate of [observation(13, 79, 9000), { ...late, viewingAngles: [] },
        { ...late, viewingAngles: [{ ...late.viewingAngles[0], start: 1 }] },
        { ...late, viewingAngles: [{ ...late.viewingAngles[0], evidenceCueIds: ['G2', 'G2'] }] }]) {
        expect(preferQuietAngles([...selected, candidate], selected, budget).swaps).toEqual([]);
    }
});
