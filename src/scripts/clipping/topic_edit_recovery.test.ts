export {};
const own = require('../own_stream_clipper');
const generator = require('../ai_text_generator');
const plan = (first, last, next, continuation = 'next_topic') => ({
    ranges: [{ startCueId: first, endCueId: last, action: 'keep', role: 'closing', reason: '完整事件及后续' }],
    closingReason: '读到后续换题', continuation, nextCueId: next });
const clip = (id, start, end, topicEditPlan) => ({ candidateIndex: id, startCueId: start, endCueId: end, topicEditPlan,
    evidenceCueIds: [start], evidenceDanmakuIds: [], title: '完整事件', coverText: '完整\n话题', description: '事情的经过', reason: '上下文完整', sourceKind: 'recount', score: 90 });

test('retaining an omitted keep group still requires independent boundary approval', async () => {
    const draft = clip(7, 'G1', 'G3', { ...plan('G1', 'G3', 'G4'), ranges: [
        { startCueId: 'G1', endCueId: 'G1', action: 'keep', role: 'setup', reason: '起因' },
        { startCueId: 'G3', endCueId: 'G3', action: 'keep', role: 'closing', reason: '回应' }
    ] });
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt, options) => {
        if (options.requestPhase.endsWith('-boundary-review')) {
            expect(prompt).toContain('retain_unassigned_groups');
            return { text: JSON.stringify({ clips: [{ candidateIndex: 7, approved: false, issues: ['真实结尾仍缺必要回答'], requiredEndCueId: '' }] }), meta: {} };
        }
        return { text: JSON.stringify({ clips: [draft] }), meta: {} };
    });
    try {
        const diagnostics: any = { requests: [], errors: [] };
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 30 }], { segments: [
            { start: 0, end: 5, text: '起因' }, { start: 10, end: 15, text: '漏标的完整原话' },
            { start: 20, end: 30, text: '回应' }, { start: 40, end: 45, text: '下一话题' }
        ] }, [], {}, own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(result).toEqual([]);
        expect(diagnostics.validation.rejected[0].reason).toBe('topic_boundary_incomplete');
        expect(generate.mock.calls[0][0]).toContain('不能只删引用却留下断言');
        expect(generate).toHaveBeenCalledTimes(6);
    } finally { generate.mockRestore(); }
});

test('an invalid extension retries only the rejected candidate and requires fresh independent approval', async () => {
    const parsed = { segments: [{ start: 0, end: 10, text: '起因' }, { start: 20, end: 30, text: '真正结尾' },
        { start: 50, end: 60, text: '下一话题' }, { start: 800, end: 807, text: '简短交流' }, { start: 820, end: 830, text: '无关下一句' }] };
    const approved = id => ({ candidateIndex: id, approved: true, issues: [], requiredEndCueId: '' });
    const response = (...clips) => ({ text: JSON.stringify({ clips }), meta: {} });
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu')
        .mockResolvedValueOnce(response(clip(7, 'G1', 'G1', plan('G1', 'G1', 'G2')), clip(11, 'G4', 'G4', plan('G4', 'G4', 'G5'))))
        .mockResolvedValueOnce(response({ candidateIndex: 7, approved: false, issues: ['漏掉回答'], requiredEndCueId: 'G999' }, approved(11)))
        .mockResolvedValueOnce(response(clip(7, 'G1', 'G2', plan('G1', 'G2', 'G3'))))
        .mockResolvedValueOnce(response(approved(7)));
    const diagnostics = { requests: [], errors: [] };
    try {
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 10 }, { index: 11, start: 800, end: 807 }],
            parsed, [], {}, own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(result.map(c => [c.candidateIndex, c.end, c.boundaryReview.approved])).toEqual([[7, 30, true], [11, 807, true]]);
        expect(generate).toHaveBeenCalledTimes(4);
        expect(generate.mock.calls[2][0]).toContain('本组只允许 candidateIndex=7；');
        expect(generate.mock.calls[2][0]).toContain('漏掉回答');
        expect(generate.mock.calls[2][0]).not.toContain('G999');
        expect(diagnostics.errors).toEqual([]);
    } finally { generate.mockRestore(); }
});

test('expands only unfinished topic, preserves successful short clip, and refuses shortening known continuation', async () => {
    const parsed = { segments: [{ start: 0, end: 10, text: '起因' }, { start: 150, end: 160, text: '第二个例子还未结束' },
        { start: 400, end: 410, text: '真正结尾' }, { start: 420, end: 430, text: '下一话题' },
        { start: 800, end: 807, text: '简短交流' }, { start: 820, end: 830, text: '无关下一句' }] };
    const good = clip(11, 'G5', 'G5', plan('G5', 'G5', 'G6'));
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu')
        .mockResolvedValueOnce({ text: JSON.stringify({ clips: [clip(7,'G1','G2',plan('G1','G2','','needs_more')),good] }), meta: {} })
        .mockResolvedValueOnce({ text: JSON.stringify({ clips: [{ candidateIndex: 11, approved: true, issues: [], requiredEndCueId: '' }] }), meta: {} })
        .mockResolvedValueOnce({ text: JSON.stringify({ clips: [clip(7,'G1','G1',plan('G1','G1','G2'))] }), meta: {} })
        .mockResolvedValueOnce({ text: JSON.stringify({ clips: [clip(7,'G1','G3',plan('G1','G3','G4'))] }), meta: {} })
        .mockResolvedValueOnce({ text: JSON.stringify({ clips: [{ candidateIndex: 7, approved: true, issues: [], requiredEndCueId: '' }] }), meta: {} });
    const diagnostics = { requests: [], errors: [] };
    try {
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 10 }, { index: 11, start: 800, end: 807 }],
            parsed, [], {}, own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(result.map(c => [c.candidateIndex, c.end])).toEqual([[7,410],[11,807]]);
        expect(generate).toHaveBeenCalledTimes(5);
        expect(generate.mock.calls[2][0]).toContain('本组只允许 candidateIndex=7；');
        expect(generate.mock.calls[2][0]).toContain('真正结尾');
        expect(generate.mock.calls[3][0]).toContain('topic_repair_lost_known_continuation');
    } finally { generate.mockRestore(); }
});

test('independent boundary review repairs a next group that begins with the unfinished closing sentence', async () => {
    const parsed = { segments: [
        { start: 0, end: 10, text: '夜跑却带着夜宵回家' },
        { start: 20, end: 25, text: '闻到那个味道了也很' },
        { start: 26, end: 34, text: '难很难抗拒吧。减肥药多少钱' },
        { start: 40, end: 50, text: '价格现在降了很多' }
    ] };
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt, options) => {
        if (options.requestPhase.endsWith('-boundary-review')) {
            expect(prompt).toContain('难很难抗拒吧');
            const repaired = options.requestPhase.includes('topic-repair');
            return { text: JSON.stringify({ clips: [{ candidateIndex: 7, approved: repaired,
                issues: repaired ? [] : ['G3开头仍是G2的后半句，不能只看G3中的新话题'],
                requiredEndCueId: repaired ? '' : 'G3' }] }), meta: {} };
        }
        const repaired = options.requestPhase.includes('topic-repair');
        if (repaired) expect(prompt).toContain('topic_boundary_incomplete');
        return { text: JSON.stringify({ clips: [clip(7, 'G1', repaired ? 'G3' : 'G2',
            plan('G1', repaired ? 'G3' : 'G2', repaired ? 'G4' : 'G3'))] }), meta: {} };
    });
    try {
        const diagnostics = { requests: [], errors: [] };
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 25 }], parsed, [], {},
            own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(result.map(c => c.end)).toEqual([34]);
        expect(generate).toHaveBeenCalledTimes(4);
        expect(result[0].boundaryReview.approved).toBe(true);
    } finally { generate.mockRestore(); }
});

test('persistent boundary rejection stops after two repairs without returning the truncated draft', async () => {
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (_prompt, options) => ({
        text: JSON.stringify({ clips: options.requestPhase.endsWith('-boundary-review')
            ? [{ candidateIndex: 7, approved: false, issues: ['起因与必要指代仍不完整'], requiredEndCueId: '' }]
            : [clip(7, 'G1', 'G1', plan('G1', 'G1', 'G2'))] }), meta: {} }));
    try {
        const diagnostics: any = { requests: [], errors: [] };
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 10 }],
            { segments: [{ start: 0, end: 10, text: '缺少起因的回应' }, { start: 20, end: 30, text: '下一话题' }] },
            [], {}, own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(result).toEqual([]);
        expect(generate).toHaveBeenCalledTimes(6);
        expect(diagnostics.validation.rejected[0].reason).toBe('topic_boundary_incomplete');
        expect(diagnostics.validation.rejected[0].title).toBeTruthy();
        expect(diagnostics.validation.rejected[0].start).toBe(0);
        expect(diagnostics.validation.rejected[0].end).toBe(10);
    } finally { generate.mockRestore(); }
});

test('an exact adjacent closing cue skips rewriting the whole copy, never the fresh independent review', async () => {
    const parsed = { segments: [{ start: 0, end: 10, text: '起因' }, { start: 20, end: 30, text: '真正结尾' },
        { start: 50, end: 60, text: '下一话题' }] };
    const answer = row => ({ text: JSON.stringify({ clips: [row] }), meta: {} });
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu')
        .mockResolvedValueOnce(answer(clip(7, 'G1', 'G1', plan('G1', 'G1', 'G2'))))
        .mockResolvedValueOnce(answer({ candidateIndex: 7, approved: false, issues: ['遗漏回答'], requiredEndCueId: 'G2',
            suggestedEdges: { startCueId: 'G1', endCueId: 'G2', closingReason: '回答后转入下一话题' } }))
        .mockResolvedValueOnce(answer({ candidateIndex: 7, approved: true, issues: [], requiredEndCueId: '' }));
    try {
        const diagnostics: any = { requests: [], errors: [] };
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 10 }], parsed, [], {},
            own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(diagnostics.edgeDrafts).toBe(1);
        expect(generate).toHaveBeenCalledTimes(3);
        expect(generate.mock.calls[2][1].requestPhase).toMatch(/boundary-review$/);
        expect(result).toHaveLength(1);
        expect(result[0].end).toBeGreaterThanOrEqual(30);
        expect(diagnostics.errors).toEqual([]);
    } finally { generate.mockRestore(); }
});

test('a small revision after a full rewrite also uses the independent reviewer instead of another full rewrite', async () => {
    const parsed = { segments: [{ start: 0, end: 10, text: '起因' }, { start: 20, end: 30, text: '第一次解释' },
        { start: 40, end: 50, text: '纠正后的结论' }, { start: 70, end: 80, text: '换题' }] };
    const answer = row => ({ text: JSON.stringify({ clips: [row] }), meta: {} });
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu')
        .mockResolvedValueOnce(answer(clip(7, 'G1', 'G1', plan('G1', 'G1', 'G2'))))
        .mockResolvedValueOnce(answer({ candidateIndex: 7, approved: false, issues: ['漏了关键解释'], requiredEndCueId: 'G2' }))
        .mockResolvedValueOnce(answer(clip(7, 'G1', 'G2', plan('G1', 'G2', 'G3'))))
        .mockResolvedValueOnce(answer({ candidateIndex: 7, approved: false, issues: ['漏了自纠'], requiredEndCueId: 'G3',
            suggestedEdges: { startCueId: 'G1', endCueId: 'G3', closingReason: '纠正后才收束' } }))
        .mockResolvedValueOnce(answer({ candidateIndex: 7, approved: true, issues: [], requiredEndCueId: '' }));
    try {
        const diagnostics: any = { requests: [], errors: [] };
        const result = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 10 }], parsed, [], {},
            own.getOwnStreamClipsConfig({}), { ai: { text: { provider: 'daiYu' } } }, diagnostics, '主播', { selectedOnly: true });
        expect(generate).toHaveBeenCalledTimes(5);
        expect(generate.mock.calls[2][0]).toContain('漏了关键解释');
        expect(generate.mock.calls[4][1].requestPhase).toMatch(/boundary-review$/);
        expect(result[0].end).toBeGreaterThanOrEqual(50);
        expect(diagnostics.edgeDrafts).toBe(1);
    } finally { generate.mockRestore(); }
});

test('an approved detail review reaches peer search without a second editorial model request', async () => {
    const fs = require('fs/promises'), path = require('path');
    const root = await fs.mkdtemp(path.join(require('os').tmpdir(), 'detail-coverage-'));
    const sourceSrt = path.join(root, 'original.srt');
    const segments = [{ start: 0, end: 10, text: '我找到了礼物' }, { start: 20, end: 30, text: '没想到是兔子' },
        { start: 50, end: 60, text: '下一话题' }];
    const info = { roomId: '2', streamerName: '主播' };
    const config = { ai: { text: { provider: 'daiYu' } }, clipCuration: { enabled: true, roomIds: ['2'], ownMinAssessmentScore: 75 } };
    const assessment = { worthPublishing: true, score: 95, reason: '揭晓礼物', queries: ['主播 礼物 兔子'] };
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (_prompt, options) => ({
        text: JSON.stringify({ clips: [options.requestPhase.endsWith('-boundary-review')
            ? { candidateIndex: 7, approved: true, issues: [], requiredEndCueId: '', assessment }
            : clip(7, 'G1', 'G2', plan('G1', 'G2', 'G3'))] }), meta: {} }));
    try {
        await fs.writeFile(sourceSrt, 'evidence');
        const selected = await own.refineCandidatesWithAI([{ index: 7, start: 0, end: 30 }], { segments }, [], info,
            own.getOwnStreamClipsConfig({}), config, { requests: [], errors: [] }, '主播', { selectedOnly: true, phase: 'detail-1' });
        expect(selected).toHaveLength(1);
        expect(generate.mock.calls[1][0]).toContain('worthPublishing');
        const api = { accountId: jest.fn(async () => '1'), search: jest.fn(async () => []), act: jest.fn() };
        const request = jest.fn();
        const { curateClipWindows } = require('../workflow-runtime').loadWorkflow('clipping/peerCoverageRuntime');
        const [curated] = await curateClipWindows([{ ...selected[0], globalSelection: { score: 93 } }], {
            kind: 'own', config, info, sourceSrt, sourceMedia: 'source.mp4', outputRoot: root,
            statePath: path.join(root, 'support.json'), segments, planOnly: true
        }, request, api);
        expect(request).not.toHaveBeenCalled();
        expect(curated.curation).toMatchObject({ status: 'original', score: 95, assessmentSource: 'boundary_review' });
        expect(api.search).toHaveBeenCalled();
        expect(api.act).not.toHaveBeenCalled();
        expect(generate).toHaveBeenCalledTimes(2);
    } finally { generate.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
});
