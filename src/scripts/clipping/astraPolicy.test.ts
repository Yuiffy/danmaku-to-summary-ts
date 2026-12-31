import { nativePacket, planMediaReview, readFinding, sampleFrames } from './astraPolicy';

const qa = { status: 'passed', listeningPolicy: 'verified_original_v1', listeningReview: 'not_required',
    seams: [{ at: 90.1, jump: .03 }, { at: 24, jump: .01 }, { at: 29.9, jump: .02 }] };
const windows = [{ start: 0, end: 5 }, { start: 21, end: 32.9 }, { start: 87.1, end: 93.1 }, { start: 115, end: 120 }];

test('focuses on the largest measured output seam, merges overlaps and never uses source timestamps', () => {
    const plan = planMediaReview({ audioQa: qa, editorialTimeline: { pieces: [
        { outputStart: 0 }, { outputStart: 24, sourceStart: 5000 }
    ] } }, 120, true);
    expect(plan).toEqual({ reason: 'cut', focus: 90.1, windows, video: true });
    const frames = sampleFrames(plan, [1, 25, 89, 90, 99], ['cover', 'start', 'cut', 'first', 'last', 'gap']);
    expect(frames).toEqual({ images: ['first', 'last'], times: [89, 90] });
    const packet = nativePacket(plan, [
        { start: 20.9, end: 21.1, text: 'crossing the edge', speaker: 'private' } as any,
        { start: 60, end: 65, text: 'unsampled', asrEvidence: { raw: 'raw' } } as any
    ], 120, frames.times);
    expect(JSON.parse(packet)).toMatchObject({ focus: 90.1, cues: [[20.9, 21.1, 'crossing the edge']], frames: [89, 90] });
    expect(packet).not.toMatch(/unsampled|private|raw|5000/);
});

test('requires verified, normal-speed original audio for windowing and preserves dense, short, mixed and uncertain tracks', () => {
    for (const [artifact, duration, verified] of [
        [{ audioQa: qa }, 120, false], [{ audioQa: qa }, 40, true],
        [{ audioQa: { ...qa, listeningReview: 'pending' } }, 120, true],
        [{ audioQa: { ...qa, seams: [{ at: 7, suspect: true }] } }, 120, true],
        [{ audioQa: qa, creativePlan: { music: true } }, 120, true],
        [{ audioQa: qa, creativePlan: { effects: [{ sound: 'b' }] } }, 120, true],
        [{ audioQa: qa, automaticSubtitleRepair: {} }, 120, true],
        [{ audioQa: { ...qa, seams: Array.from({ length: 18 }, (_, i) => ({ at: 9 + i * 9 })) } }, 200, true],
        [{ editPlan: { keep: [{}, {}] } }, 130, true]
    ] as const) expect(planMediaReview(artifact, duration, verified).windows).toEqual([{ start: 0, end: duration }]);
    expect(planMediaReview({}, 20)).toEqual({ reason: 'continuous', windows: [], video: false });
    expect(planMediaReview({ creativePlan: { effects: [{ zoom: 2, start: 10, end: 14 }] } }, 20)).toMatchObject({ reason: 'visual', focus: 12 });
    expect(planMediaReview({ creativePlan: { music: 'playful' } }, 30)).toMatchObject({ reason: 'audio', video: false });
});

test('accepts a timed finding only in the supplied audio or visual evidence', () => {
    const finding = { status: 'uncertain', category: 'caption', at: 24.2, issue: '字幕漏了否定词' };
    const read = (extra: object) => readFinding(JSON.stringify({ ...finding, ...extra }), windows, [24], { start: 89, end: 91 });
    expect(read({})).toEqual({ check: 'subtitles', issue: '成片 24.2 秒，字幕漏了否定词' });
    expect(read({ category: 'visual', at: 24 })?.check).toBe('visuals');
    expect(read({ category: 'visual', at: 90.4 })?.check).toBe('visuals');
    expect(read({ category: 'join' })?.check).toBe('content');
    expect(read({ status: 'clear', category: 'none', issue: '', at: null })).toBeNull();
    for (const patch of [{ at: 17 }, { at: '22' }, { category: 'visual', at: 25 }, { at: 200 },
        { status: 'clear' }, { status: 'passed' }, { category: 'other' }, { issue: '' }, { issue: 'x'.repeat(161) }]) {
        expect(() => read(patch)).toThrow('Invalid');
    }
});
