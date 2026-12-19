import { alternateTitle, pausePadding, joins, preferCompact, seamAudio, titleOptions } from './editComparison';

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
