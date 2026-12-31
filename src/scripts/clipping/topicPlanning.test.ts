import { orderedTopicPlanner } from './topicPlanning';

const groups = [1, 2, 3, 4].map(id => ({ id, start: id * 100, end: id * 100 + 30 }));
const journal = () => ({ requests: [] as number[], failures: [] as number[], preflightGroups: [] as number[] });

test('overlaps two independent groups, preserves source order and waits for earlier local media work', async () => {
    const log = journal(), events: string[] = [], released: Array<() => void> = [];
    let active = 0, high = 0;
    const read = orderedTopicPlanner(groups, log, true, async ({ id }, local, previous) => {
        events.push('start' + id);
        high = Math.max(high, ++active);
        if (id % 2 === 1) await new Promise<void>(resolve => { released.push(resolve); });
        else released.shift()!();
        events.push('answer' + id);
        local.requests.push(id);
        local.preflightGroups = [id];
        if (previous) await previous;
        events.push('audio' + id);
        active--;
        return id;
    });
    const order = [];
    for (const group of groups) order.push(await read(group));
    expect(high).toBe(2);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(events.slice(0, 4)).toEqual(['start1', 'start2', 'answer2', 'answer1']);
    expect(events.filter(row => row.startsWith('audio'))).toEqual(['audio1', 'audio2', 'audio3', 'audio4']);
    expect(log).toEqual({ requests: order, failures: [], preflightGroups: order });
});

test('a prefetched failure is held until its turn and never causes an extra paid request or loses its neighbors', async () => {
    const log = journal();
    const plan = jest.fn(async (group: typeof groups[number], local: { requests: unknown[]; failures: unknown[] }) => {
        local.requests.push(group.id);
        if (group.id === 2) { local.failures.push(group.id); throw new Error('second failed'); }
        await new Promise<void>(resolve => setImmediate(resolve));
        return group.id;
    });
    const read = orderedTopicPlanner(groups, log, true, plan);
    expect(await read(groups[0])).toBe(1);
    expect(log.requests).toEqual([1]);
    await expect(read(groups[1])).rejects.toThrow('second failed');
    expect(await read(groups[2])).toBe(3);
    expect(await read(groups[3])).toBe(4);
    expect(log.requests).toEqual([1, 2, 3, 4]);
    expect(log.failures).toEqual([2]);
    expect(plan).toHaveBeenCalledTimes(4);
});

test.each([true, false])('overlapping footage and serial mode never start early (parallel=%p)', async parallel => {
    const pair = [groups[0], { ...groups[1], start: parallel ? 115 : 200 }];
    const log = journal(), events: number[] = [];
    const read = orderedTopicPlanner(pair, log, parallel, async group => {
        events.push(group.id);
        await Promise.resolve();
        events.push(-group.id);
    });
    for (const group of pair) await read(group);
    expect(events).toEqual([1, -1, 2, -2]);
});

test.each([1, 2])('real preflight spends shared audio budget in source order with concurrency %i', async concurrency => {
    const { buildPreflightEvidence } = require('./preflight_evidence');
    const { buildTopicEditorialGroups } = require('./topic_editorial');
    const { getClipTopicsConfig } = require('./topic_config');
    const { prepareTopicGroups } = require('./preflight_runner');
    const workflow = require('../workflow-runtime'), load = workflow.loadWorkflow;
    const clips = { keywords: ['小岁'], ai: { selectionCacheEnabled: false }, review: { enabled: true, mode: 'preflight',
        model: 'gpt-6-luna', modelProfile: null, strategy: 'single', qualityRules: false,
        reasoningEffort: 'high', audioChecks: { enabled: true } } };
    const root = { ai: { text: { provider: 'daiYu' } }, clipTopics: clips };
    const config = getClipTopicsConfig(root);
    const rows = [{ start: 1, end: 8, text: '这是昵称小岁' }, { start: 800, end: 810, text: '这是另一位小岁' }];
    const bursts = rows.map(row => ({ ...row, matchSegments: [{ ...row, matchedKeywords: ['小岁'] }] }));
    const evidence = buildPreflightEvidence(rows);
    const pair = buildTopicEditorialGroups(bursts, evidence, config);
    const log: any = journal(), audio: string[] = [], answers: string[] = [];
    const boundary = jest.fn(async (_plan, input, _config, _source, budget) => {
        audio.push(input.groupId);
        const usage = budget.topicAudioBudget ??= { windows: 0 };
        usage.windows++;
        return null;
    });
    const spy = jest.spyOn(workflow, 'loadWorkflow').mockImplementation(key =>
        key === 'clipping/topicRecovery' ? { ...load(key), prepareBoundaryAudio: boundary } : load(key));
    const generate = jest.spyOn(require('../ai_text_generator'), 'generateTextWithDaiYu').mockImplementation(async (prompt: any) => {
        const input = JSON.parse(prompt.split('SOURCE EVIDENCE:\n')[1]);
        if (input.groupId === 'E1') await new Promise<void>(resolve => setImmediate(resolve));
        answers.push(input.groupId);
        return { text: JSON.stringify({ clips: [], hits: input.hits.map((hit: any) => ({
            id: hit.id, verdict: 'false_match', reason: '片中讨论其他人', evidenceCueIds: [hit.cueId] })) }),
            meta: { model: 'gpt-6-luna', attempts: [{ model: 'gpt-6-luna', apiModeUsed: 'responses', reasoningEffortSent: 'high' }] } };
    });
    try {
        const read = prepareTopicGroups(pair, evidence, config, root, { roomId: '1' }, log, { bursts, concurrency });
        for (const group of pair) expect(await read(group)).toEqual([]);
        expect(generate).toHaveBeenCalledTimes(2);
        expect(answers).toEqual(concurrency === 1 ? ['E1', 'E2'] : ['E2', 'E1']);
        expect(audio).toEqual(['E1', 'E2']);
        expect(log.topicAudioBudget.windows).toBe(2);
        expect(log.preflightGroups.map((group: any) => group.groupId)).toEqual(['E1', 'E2']);
        expect(log.requests).toHaveLength(2);
        expect(log.failures).toHaveLength(0);
    } finally { spy.mockRestore(); generate.mockRestore(); }
});
