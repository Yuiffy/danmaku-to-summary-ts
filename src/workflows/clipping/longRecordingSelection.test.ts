import { longRecordingBudget, selectLongRecordingCandidates } from './longRecordingSelection';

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
