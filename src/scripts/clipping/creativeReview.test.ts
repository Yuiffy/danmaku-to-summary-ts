import { limitVisualDuration, reviewRemovals } from './creativeReview';

test('a small overrun only shortens the visual effect without losing speech citations', () => {
    const speech = [{ id: 'S1', start: 3, end: 14 }, { id: 'S2', start: 14.1, end: 15 }];
    const draft = { moments: [{ start: 2, end: 14.395, speechIds: ['S1'], reason: '表情变化' }] };
    const result = limitVisualDuration(draft, speech, 20, 12);
    expect(result?.draft.moments[0]).toEqual({ ...draft.moments[0], end: 14 });
    expect(draft.moments[0].end).toBe(14.395);
    for (const patch of [{ end: 14.6 }, { speechIds: ['S2'] }, { end: 13 }, { speechIds: ['no'] }]) {
        expect(limitVisualDuration({ moments: [{ ...draft.moments[0], ...patch }] }, speech, 20, 12)).toBeUndefined();
    }
});

test('a structured review may suggest removing an existing overlay but never change sound or coordinates', () => {
    const effect = { danmaku: { style: 'bubble' }, sound: 'original' };
    const raw = { effects: [{ momentId: 'M1', ...effect }] };
    const plan = { effects: [{ id: 'M1', ...effect }] };
    const repair = { momentId: 'M1', remove: ['danmaku'], reason: '挡住头部' };
    const qa = { approved: false, checks: { meaning: true }, issues: ['遮挡'], repairs: [repair] };
    const result = reviewRemovals(qa, plan, raw);
    expect(result?.raw.effects[0]).toMatchObject({ danmaku: null, sound: 'original' });
    expect(raw.effects[0].danmaku).toBeTruthy();
    for (const patch of [{ approved: true }, { needsSourceExpansion: true }, { repairs: [{ ...repair, x: .2 }] },
        { repairs: [{ ...repair, remove: ['sound'] }] }, { repairs: [repair, repair] }, { checks: { meaning: false } }]) {
        expect(reviewRemovals({ ...qa, ...patch }, plan, raw)).toBeUndefined();
    }
});
