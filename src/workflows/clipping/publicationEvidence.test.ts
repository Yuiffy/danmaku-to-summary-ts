import { referenceCreativeHistory, referenceSourceEvidence } from './publicationEvidence';

test('reference only uniquely matched, identical nested evidence while retaining source words and speaker identity', () => {
    const row = { start: 1, end: 3, text: '这句完整保留', speaker: 'host', asrEvidence: { raw: 'literal' },
        speakerEvidence: { label: 'private-voice-row' } };
    const item = { ...row, index: 7 };
    const cue = { id: 'G7', items: [item] };
    const original = structuredClone([row, cue]);
    expect(referenceSourceEvidence([row], [cue])).toEqual([{ start: 1, end: 3, text: row.text, speaker: 'host',
        evidenceItemRef: { cueId: 'G7', itemIndex: 7 } }]);
    for (const cues of [undefined, [], [cue, cue], [{ ...cue, items: [{ ...item, text: '其他' }] }],
        [{ ...cue, items: [{ ...item, speakerEvidence: {} }] }], [{ ...cue, items: [{ ...item, asrEvidence: null }] }]]) {
        expect(referenceSourceEvidence([row], cues)).toEqual([row]);
    }
    expect([row, cue]).toEqual(original);
});

test('unique creative feedback remains intact when the independent QA history differs', () => {
    const creative = { stage: 'edit', history: [{ passed: true, issue: 'correction' }] };
    expect(referenceCreativeHistory(creative, structuredClone(creative))).toEqual({ stage: 'edit', historyRef: 'qaResult.history' });
    expect(referenceCreativeHistory(creative, { history: [] })).toBe(creative);
    expect(referenceCreativeHistory(creative)).toBe(creative);
});
