export {};
const { parseBoundaryReviews, boundaryReviewPrompt, boundaryReviewConfig } = require('./topic_boundary_review');
const clips = [{ candidateIndex: 7, end: 25 }, { candidateIndex: 11, end: 50 }];
const evidence = { byId: new Map([['G3', { id: 'G3', end: 34 }], ['G4', { id: 'G4', end: 50 }]]) };
const allowed = new Set(['G3']);
const approved = id => ({ candidateIndex: id, approved: true, issues: [], requiredEndCueId: '' });
const parse = rows => parseBoundaryReviews(JSON.stringify({ clips: rows }), clips, evidence, allowed);

test.each([
    [approved(7)], [approved(7), approved(7)], [approved(7), approved(99)],
    [{ ...approved(7), issues: ['仍然缺结尾'] }, approved(11)],
    [{ ...approved(7), approved: false }, approved(11)],
    [{ ...approved(7), approved: false, issues: ['缺结尾'], requiredEndCueId: 'G4' }, approved(11)],
    [approved(7), { ...approved(11), approved: false, issues: ['缺结尾'], requiredEndCueId: 'G3' }]
])('incomplete, contradictory or ungrounded reviews cannot approve selection: %j', (...rows) => {
    expect(() => parse(rows)).toThrow();
});

test('recovery drops only invalid extension constraints and keeps all rejections and grounded evidence', () => {
    const rejected = (id, cue) => ({ candidateIndex: id, approved: false, issues: ['缺结尾'], requiredEndCueId: cue });
    const recover = rows => parseBoundaryReviews(JSON.stringify({ clips: rows }), clips, evidence, allowed, { recoverRejectedExtensions: true });
    for (const cue of ['G999', 'G4']) {
        const rows = recover([rejected(7, cue), approved(11)]);
        expect(rows[0]).toMatchObject({ approved: false, requiredEndCueId: '', issues: ['缺结尾', expect.stringContaining('编号无效')] });
        expect(rows[1]).toEqual(approved(11));
    }
    const rows = recover([rejected(7, 'G3'), rejected(11, 'G3')]);
    expect(rows[0]).toEqual(rejected(7, 'G3'));
    expect(rows[1]).toMatchObject({ approved: false, requiredEndCueId: '' });
    expect(() => recover([{ ...approved(7), requiredEndCueId: 'G999' }, approved(11)])).toThrow();
    expect(() => recover([rejected(7, 'G999'), approved(7)])).toThrow();
    expect(() => recover([rejected(7, 'G999')])).toThrow();
});

test('a grounded rejection remains valid review data, never an approval', () => {
    expect(parse([{ ...approved(7), approved: false, issues: ['下一组开头接上未完成的句子'], requiredEndCueId: 'G3' },
        approved(11)])[0]).toMatchObject({ approved: false, requiredEndCueId: 'G3' });
});

test('an opening rejection without an end extension preserves its sibling and cannot grant approval', () => {
    const omission = { candidateIndex: 11, approved: false, issues: ['缺少开场'] };
    const recover = row => parseBoundaryReviews(JSON.stringify({ clips: [approved(7), row] }), clips, evidence, allowed,
        { recoverRejectedExtensions: true });
    expect(recover(omission)).toEqual([approved(7), { ...omission, requiredEndCueId: '' }]);
    expect(() => recover({ ...omission, issues: [] })).toThrow('Invalid');
    expect(() => recover({ ...omission, approved: true, issues: [] })).toThrow('Invalid');
    expect(() => parse([approved(7), omission])).toThrow('Invalid');
});

test('a short repair retains a preview window and title but is never approved', async () => {
    const clip = { candidateIndex: 3, title: '仍需补回回应', start: 4, end: 15, startCueId: 'G4', endCueId: 'G7', score: 93 };
    const normalized = [clip], rejected: any[] = [], requestSelectionText = jest.fn();
    await require('./topic_boundary_review').reviewBoundaries({ normalized, rejected, requestSelectionText,
        stage: { selectedOnly: true, phase: 'detail-1-topic-repair', topicMinimumEnds: { 3: 18 } }, packed: {} });
    expect(normalized).toEqual([]);
    expect(rejected).toEqual([{ ...clip, minimumEnd: 18, reason: 'topic_repair_lost_known_continuation' }]);
    expect(requestSelectionText).not.toHaveBeenCalled();
});

test('Sui fast checks keep the full subtitle table and precise edges while avoiding duplicate raw ASR data', () => {
    const config = require('./own_config').getOwnStreamClipsConfig(require('../../../config/production.json'), '25788785');
    for (const phase of ['detail-1-boundary-review', 'detail-1-topic-repair-boundary-review']) {
        const stage = boundaryReviewConfig(config, { roomId: '25788785' }, phase).ai.stages.detail;
        expect(stage).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'low' });
        expect(stage.capabilities.reasoningEfforts).toContain('low');
    }
    expect(boundaryReviewConfig(config, { roomId: '25788785' }, 'global-rerank-boundary-review').ai.stages.rerank.reasoningEffort).toBe('high');
    const cue = { id: 'G11', start: 0.23, end: 6.66, text: '这句需要保留' };
    const source = { cues: [{ ...cue, items: [{ asrEvidence: 'raw-observations' }] }] };
    const table = 'G11 0-7 [V=?] 这句需要保留';
    const prompt = boundaryReviewPrompt([{ candidateIndex: 2, start: 0, end: 7 }], table, source, true, '核对同题', true);
    expect(JSON.parse(prompt.split('\n')[1])[0].includedEnding).toEqual([cue]);
    expect(prompt).not.toContain('raw-observations');
    expect(prompt).toContain('核对同题');
    expect(prompt.endsWith(table)).toBe(true);
    expect(prompt).toContain('片尾又起了半句');
});

test('review packet separates retained closing words from context that is outside the video', () => {
    const evidence = { cues: [{ id: 'G1', start: 0, end: 25, text: '闻到味道也很' },
        { id: 'G3', start: 26, end: 34, text: '难很难抗拒吧' }] };
    const prompt = boundaryReviewPrompt([{ candidateIndex: 7, start: 0, end: 25, endCueId: 'G1' }], '字幕表', evidence);
    const packet = JSON.parse(prompt.split('\n')[1])[0];
    expect(packet.includedEnding.map(c => c.id)).toEqual(['G1']);
    expect(packet.excludedAfter.map(c => c.id)).toEqual(['G3']);
    expect(prompt).toContain('绝未进入视频');
    expect(prompt).toContain('反问、设问、感叹式疑问和完整的调侃可以是收尾');
    expect(prompt).toContain('真正等待必要答复');
    expect(prompt).toContain('只有缺失指代确实改变人物、事件或主线理解');
});

test('review packet exposes the omitted setup separately from a retained last list item', () => {
    const evidence = { cues: [
        { id: 'G1', start: 0, end: 2, text: '上一个独立话题' },
        { id: 'G4', start: 2, end: 4, text: '你要做的事情有三件' },
        { id: 'G7', start: 4, end: 6, text: '第一件先准备' },
        { id: 'G8', start: 6, end: 8, text: '第二件写封信' },
        { id: 'G12', start: 8, end: 10, text: '第三件不要与他为敌' },
        { id: 'G15', start: 10, end: 12, text: '这话怎么这么耳熟' }
    ] };
    const prompt = boundaryReviewPrompt([{ candidateIndex: 7, start: 8, end: 12,
        startCueId: 'G12', endCueId: 'G15' }], '字幕表', evidence);
    const packet = JSON.parse(prompt.split('\n')[1])[0];
    expect(packet.excludedBefore.map(c => c.id)).toEqual(['G4', 'G7', 'G8']);
    expect(packet.includedOpening.map(c => c.id)).toEqual(['G12', 'G15']);
    expect(packet.excludedAfter).toEqual([]);
});

test('enabled creative rooms use their existing QA protocol, model and usage ledger without changing selection config', () => {
    const config = { ai: { model: 'selection', stages: { detail: { model: 'detail' } } }, enhancements: {
        enabled: true, roomIds: ['1'], stageDefaults: { model: 'review', apiMode: 'responses', reasoningEffort: 'high', retry: { maxAttempts: 2 } },
        stages: { qa: { maxTokens: 12000 } }, budget: { mode: 'log_only', ledgerPath: 'shared-ledger' } } };
    const reviewed = boundaryReviewConfig(config, { roomId: '1' }, 'detail-1-boundary-review');
    expect(reviewed.ai.stages.detail).toMatchObject({ model: 'review', apiMode: 'responses', reasoningEffort: 'high', maxTokens: 12000 });
    expect(reviewed.ai.stageBudget).toEqual(config.enhancements.budget);
    expect(config.ai.stages.detail.model).toBe('detail');
    expect(boundaryReviewConfig(config, { roomId: '2' }, 'detail-1-boundary-review')).toBe(config);
});

test('a failed boundary review keeps draft titles and times for review without approving the batch', async () => {
    const diagnostics: any = {};
    const normalized = clips.map((clip, i) => ({ ...clip, title: '标题' + i, start: clip.end - 10 }));
    await expect(require('./topic_boundary_review').reviewBoundaries({ normalized, rejected: [],
        stage: { selectedOnly: true, phase: 'detail-1' }, diagnostics, config: {}, rootConfig: {}, info: {},
        packed: { subtitleEvidence: { cues: [] }, cueIds: new Set(), subtitleLines: '' },
        requestSelectionText: async () => ({ text: '{"clips":[]}' }) })).rejects.toThrow('Incomplete');
    expect(diagnostics.validation).toMatchObject({ accepted: 0, rejected: [
        { title: '标题0', start: 15, end: 25, reason: 'detail_generation_failed' },
        { title: '标题1', start: 40, end: 50, reason: 'detail_generation_failed' }
    ] });
});
