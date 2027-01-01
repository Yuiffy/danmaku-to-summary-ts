import { balancedDetails, edgeDrafts, minimumEnds, repairPrompt, runRecallChunks } from './detailSchedule';

test('staged recall starts large prompts first without changing capacity, tie order or the candidate order', async () => {
    const chunks = ['a', 'bbbb', 'cc', 'dddd', 'eee'].map(sourceText => ({ sourceText }));
    const started: string[] = [];
    let active = 0, peak = 0;
    const worker = async ({ sourceText }: { sourceText: string }) => {
        started.push(sourceText);
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return sourceText;
    };
    const original = chunks.map(row => row.sourceText);
    expect(await runRecallChunks(chunks, 2, worker, true)).toEqual(original);
    expect(started).toEqual(['bbbb', 'dddd', 'eee', 'cc', 'a']);
    expect(peak).toBe(2);
    expect(chunks.map(row => row.sourceText)).toEqual(original);
    for (const [slots, staged] of [[1, true], [2, false], [5, true]] as const) {
        started.length = 0;
        expect(await runRecallChunks(chunks, slots, worker, staged)).toEqual(original);
        expect(started).toEqual(original);
    }
    expect(await runRecallChunks([], 4, worker, true)).toEqual([]);
});

test('repair planning preserves earlier extensions and binds additional evidence to its own candidate', () => {
    const previous = { 1: 90, 2: 43 };
    const more = { continuation: 'needs_more' };
    const result = minimumEnds(previous, [{ candidateIndex: 1, minimumEnd: 33 }, { candidateIndex: 2, minimumEnd: 50 }],
        [{ candidateIndex: 2, topicEditPlan: more, endCueId: 'G4' }, { candidateIndex: 3, topicEditPlan: more, endCueId: 'missing' },
            { candidateIndex: 4, topicEditPlan: { continuation: 'next_topic' }, endCueId: 'G4' }], new Map([['G4', { end: 87 }]]));
    expect(result).toEqual({ 1: 90, 2: 87 });
    expect(previous).toEqual({ 1: 90, 2: 43 });
});

test('keeps the same request count and stable chronological packets while isolating dense sections', () => {
    for (let n = 0; n <= 24; n++) {
        const candidates = Array.from({ length: n }, (_, i) => ({ start: i * 30, end: i * 30 + 10 }));
        const groups = balancedDetails(candidates, 3, [{ start: 0, end: 9, text: '字'.repeat(8000) }], 1);
        expect(groups).toHaveLength(Math.ceil(n / 3));
        expect(groups.flat()).toEqual(candidates);
        expect(groups.every(rows => rows.length >= 1 && rows.length <= 3)).toBe(true);
        if (n % 3 === 1) expect(groups[0]).toHaveLength(1);
    }
});
test('only strips repeated evidence from the prompt when the exact prior edit is present', () => {
    const previous = { candidateIndex: 9, topicEditPlan: { ranges: [{ action: 'keep' }] } };
    const issue = { reason: 'topic_boundary_incomplete', candidateIndex: 9, issues: ['missing G7'], minimumEnd: 88,
        suggestedEdges: { endCueId: 'G7' }, startCueId: 'G3', endCueId: 'G6', title: 'original',
        grounding: { subtitleIds: ['G4'], issues: ['uncertain_source'], subtitles: ['long quote'], audience: ['long message'] },
        base: { base: { title: 'prior recall' } }, topicEditPlan: previous.topicEditPlan };
    const request = { issues: [issue], previousPlans: [previous] };
    const reduced = repairPrompt(request);
    expect(reduced.issues[0]).toEqual({ reason: issue.reason, candidateIndex: 9, issues: issue.issues, minimumEnd: 88,
        suggestedEdges: issue.suggestedEdges, startCueId: 'G3', endCueId: 'G6', title: 'original',
        grounding: { subtitleIds: ['G4'], issues: ['uncertain_source'] } });
    expect(reduced.previousPlans).toBe(request.previousPlans);
    expect(issue.base.base.title).toBe('prior recall');
    for (const extra of [{ phase: 'pre-render' }, { previousPlans: [] }, { previousPlans: [previous, previous] },
        { previousPlans: [{ ...previous, candidateIndex: 1 }] }]) expect(repairPrompt({ ...request, ...extra }).issues).toEqual([issue]);
});

test('refuses ambiguous or out-of-context edge edits and preserves the submitted draft', () => {
    const cues = Array.from({ length: 9 }, (_, i) => ({ id: 'G' + i, start: i * 10, end: i * 10 + 9 }));
    const allowed = new Set(cues.map(row => row.id));
    const original = { candidateIndex: 1, startCueId: 'G0', endCueId: 'G1', evidenceCueIds: ['G0'],
        topicEditPlan: { ranges: [{ action: 'keep', startCueId: 'G0', endCueId: 'G1' }] } };
    const row = { candidateIndex: 1, reason: 'topic_boundary_incomplete', minimumEnd: 29,
        suggestedEdges: { startCueId: 'G0', endCueId: 'G2', closingReason: '完整结束' } };
    expect(edgeDrafts([row], [original], cues, allowed)?.[0].topicEditPlan.ranges[0].endCueId).toBe('G2');
    expect(original.topicEditPlan.ranges[0].endCueId).toBe('G1');
    for (const bad of [{ minimumEnd: 30 }, { reason: 'other' }, { suggestedEdges: null },
        { suggestedEdges: { ...row.suggestedEdges, endCueId: 'G7' } }]) {
        expect(edgeDrafts([{ ...row, ...bad }], [original], cues, allowed)).toBeUndefined();
    }
    expect(edgeDrafts([row, row], [original], cues, allowed)).toBeUndefined();
    const trim = { ...row, suggestedEdges: { ...row.suggestedEdges, startCueId: 'G1' } };
    expect(edgeDrafts([trim], [original], cues, allowed)).toBeUndefined();
    expect(edgeDrafts([trim], [{ ...original, evidenceCueIds: ['G1'] }], cues, allowed)).toHaveLength(1);
    allowed.delete('G2');
    expect(edgeDrafts([row], [original], cues, allowed)).toBeUndefined();
});
