import { alternateTitle, compactCanSaveTime, pausePadding, joins, preferCompact, preserveStoryPauses, seamAudio, titleOptions } from './editComparison';

test('pause trial keeps short consecutive 1x beats without overwriting editorial decisions', () => {
    const cues = ['a', 'b', 'c'].map((id, i) => ({ id, start: i * 4, end: i * 4 + 1 }));
    const a = { fromCue: 'a', toCue: 'a' }, b = { fromCue: 'b', toCue: 'b' };
    expect(preserveStoryPauses([a, b], cues)).toEqual([{ ...a, holdAfterSeconds: 3 }, b]);
    expect(a).not.toHaveProperty('holdAfterSeconds');
    for (const pair of [[a, { fromCue: 'c', toCue: 'c' }], [{ ...a, holdAfterSeconds: 0 }, b],
        [a, { ...b, actionBeforeSeconds: 0 }], [{ ...a, speed: 2 }, b], [a, { ...b, speed: 2 }]]) {
        expect(preserveStoryPauses(pair, cues)).toEqual(pair);
    }
    cues[1].start += .001;
    expect(preserveStoryPauses([a, b], cues)).toEqual([a, b]);
});

test('the protected union only skips a second native-speed draft when it cannot be selected', () => {
    const frozen = [{ start: 60, end: 104 }, { start: 0, end: 52 }, { start: 5, end: 15 }];
    expect(compactCanSaveTime(100, frozen)).toBe(false);
    expect(frozen[0].start).toBe(60);
    expect(compactCanSaveTime(100, frozen.slice(1))).toBe(true);
    expect(compactCanSaveTime(100, [{ start: 1, end: 93 }])).toBe(true);
    expect(compactCanSaveTime(60, [{ start: 0, end: 55 }])).toBe(false);
    expect(compactCanSaveTime(60, [])).toBe(true);
});

test('compares only materially tighter candidates without arbitrarily cutting most of the story', () => {
    const base = { duration: 175, keep: [] };
    expect(preferCompact(base, { duration: 86, keep: [] })).toBe(true);
    expect(preferCompact(base, { duration: 170, keep: [] })).toBe(false);
    expect(preferCompact(base, { duration: 35, keep: [] })).toBe(false);
    expect(titleOptions({ title: 'a', titleOptions: ['a', 'b', 'c'] })).toHaveLength(3);
    expect(titleOptions({ title: 'a', titleOptions: ['a', 'a', 'c'] })).toEqual([]);
});
test('computes seam positions in output seconds and marks isolated audio discontinuities', () => {
    const cuts = joins([{ start: 0, end: 2, speed: 2 }, { start: 2, end: 3, hold: .5 }, { start: 4, end: 5 }]);
    expect(cuts).toEqual([{ at: 2.5, left: 3, right: 4 }]);
    const pcm = Buffer.alloc(3 * 16000 * 8);
    expect(seamAudio(pcm, cuts)[0].suspect).toBe(false);
    pcm.writeFloatLE(1, 40000 * 8);
    expect(seamAudio(pcm, cuts)[0].suspect).toBe(true);
});

test('a reviewer may select only a numbered option, never submit arbitrary new text', () => {
    const options = ['A', '这是我的插件吗？', 'C'];
    expect(alternateTitle(options, 2, ['这个，这是我的插件吗'])).toBe(options[1]);
    expect(alternateTitle(options, 2, ['没有依据'])).toBeUndefined();
    for (const pick of [0, 4, 2.1, '2', 'new text']) expect(alternateTitle(options, pick, [options[1]])).toBeUndefined();
    expect(pausePadding(.12, .22)).toBe(.06);
    expect(pausePadding(-.12, .22)).toBe(0);
});

test('only measured original audio with every normal-speed seam accounted for may omit human listening', () => {
    const { originalAudioVerified } = require('./editComparison');
    const keep = [{ start: 0, end: 3 }, { start: 6, end: 10 }];
    const plan = { workflow: 'creative', duration: 7, effects: [{ zoom: {} }], timeline: { keep } };
    const audio = { version: 1, status: 'passed', issues: [], sampleRate: 16000, channels: 2, seconds: 7,
        correlation: .9994, gain: .9988, originalGain: .9982, outsideErrorRms: .0024, peak: .95, dialogueBlocksChecked: 12,
        effects: [], spedSpans: [], originalPcmSha256: 'a'.repeat(64), renderedPcmSha256: 'b'.repeat(64),
        seams: [{ ...joins(keep)[0], suspect: false, jump: .003 }] };
    expect(originalAudioVerified(plan, audio)).toBe(true);
    expect(originalAudioVerified({ ...plan, timeline: undefined }, { ...audio, seams: undefined })).toBe(true);
    for (const change of [{ status: 'failed' }, { gain: null }, { originalGain: 1.1 }, { correlation: .98 }, { peak: 1 },
        { effects: [{}] }, { spedSpans: [{}] }, { issues: ['bad'] }, { seconds: 6 }, { dialogueBlocksChecked: 0 },
        { originalPcmSha256: null }, { outsideErrorRms: NaN }, { seams: [] }, { seams: [{ ...audio.seams[0], suspect: true }] },
        { seams: [{ ...audio.seams[0], jump: .2 }] }, { seams: [{ ...audio.seams[0], left: 3.5 }] }]) {
        expect(originalAudioVerified(plan, { ...audio, ...change })).toBe(false);
    }
    for (const change of [{ music: {} }, { contextQuestion: {} }, { audioAdjustments: [{}] }, { effects: [{ sound: 'laugh' }] },
        { timeline: { keep, holds: [{}] } }, { timeline: { keep: [{ ...keep[0], speed: 2 }, keep[1]] } }]) {
        expect(originalAudioVerified({ ...plan, ...change }, audio)).toBe(false);
    }
});
