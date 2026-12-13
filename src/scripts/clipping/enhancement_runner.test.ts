export {};
const fs = require('fs');
const os = require('os');
const path = require('path');
const { enhancementEnabled, runEnhancements, selectExperimentBatch } = require('./enhancement_runner');

test('enhancements require both an explicit switch and a matching room', async () => {
    const metadata = { copy: { title: 'Existing' } };
    expect(enhancementEnabled({ enabled: true, roomIds: [] }, 'room')).toBe(false);
    expect(enhancementEnabled({ enabled: false, roomIds: ['room'] }, 'room')).toBe(false);
    expect(await runEnhancements(metadata, { config: {}, info: { roomId: 'room' } })).toBe(metadata);
});

test('ordinary controls do not run per-clip enhancement or require an AI review', async () => {
    const metadata = { uploadReady: true, precisionExperiment: { selected: false } };
    expect(await runEnhancements(metadata, { config: { enhancements: { enabled: true, roomIds: ['room'],
        experiment: { enabled: true } } }, info: { roomId: 'room' } })).toBe(metadata);
});

test('automatic own-stream precision uses the retained actor IDs without mutating shared evidence', async () => {
    const metadata = { mode: 'own_stream_fun_review', precisionExperiment: { selected: true } };
    const cue = { id: 'G1', start: 99, end: 102, text: 'before inside', items: [
        { index: 0, start: 99, end: 100, text: 'before' }, { index: 1, start: 100, end: 102, text: 'inside' }
    ] };
    const subtitleEvidence = { cues: [cue], byId: new Map([[cue.id, cue]]) };
    const context = { config: { enhancements: { enabled: true, workflow: 'creative', roomIds: ['room'] } },
        info: { roomId: 'room' }, clip: { attributionRequired: true, start: 100, end: 110 }, subtitleEvidence };
    const creative = jest.spyOn(require('./creative_runner'), 'runCreativeEnhancement').mockResolvedValue(metadata);
    try {
        await runEnhancements(metadata, context);
        const projected = (creative.mock.calls[0][1] as typeof context).subtitleEvidence;
        expect(projected.byId.get('G2')).toMatchObject({ text: 'inside', originalGroupId: 'G1', start: 100 });
        expect(context.subtitleEvidence).toBe(subtitleEvidence);
        expect(subtitleEvidence.cues).toHaveLength(1);
        expect(subtitleEvidence.byId.get('G1')?.text).toBe('before inside');
        expect(subtitleEvidence.byId.has('G2')).toBe(false);
    } finally { creative.mockRestore(); }
});

test('explicit keyword precision may use the shared creative runner without an own-stream room match', async () => {
    const creative = jest.spyOn(require('./creative_runner'), 'runCreativeEnhancement').mockResolvedValue({
        creativeResult: { status: 'edited' }
    });
    try {
        const metadata: any = { publicationKind: 'keyword_topic', precisionExperiment: { selected: true } };
        const result = await runEnhancements(metadata, {
            config: { enhancements: { enabled: true, workflow: 'creative', roomIds: ['live-room'] } },
            info: { roomId: 'streamer-uid' }, options: { allowKeywordTopicPrecision: true }
        });
        expect(creative).toHaveBeenCalledTimes(1);
        expect(result.creativeResult.status).toBe('edited');
    } finally { creative.mockRestore(); }
});

test('a replayed keyword candidate without publicationKind still reaches the creative runner', async () => {
    const creative = jest.spyOn(require('./creative_runner'), 'runCreativeEnhancement').mockResolvedValue({
        creativeResult: { status: 'edited' }
    });
    try {
        const metadata: any = { mode: 'topic_candidate_manual_cut', precisionExperiment: { selected: true } };
        const result = await runEnhancements(metadata, {
            config: { enhancements: { enabled: true, workflow: 'creative', roomIds: ['live-room'] } },
            info: { roomId: 'streamer-uid' }, options: { allowKeywordTopicPrecision: true }
        });
        expect(creative).toHaveBeenCalledTimes(1);
        expect(result.creativeResult.status).toBe('edited');
    } finally { creative.mockRestore(); }
});

test('all eligible creative clips are selected without another model request while unresolved copy and attribution remain blocked', async () => {
    const generate = jest.spyOn(require('../ai_text_generator'), 'generateTextWithDaiYu');
    const clips = [
        { start: 0, end: 30, title: 'First complete highlight' },
        { start: 30, end: 60, title: 'Second complete highlight' },
        { start: 60, end: 90, publicCopyPending: true },
        { start: 90, end: 120, attributionRequired: true }
    ];
    const config = { ai: { enabled: true }, enhancements: { enabled: true, roomIds: ['event'], workflow: 'creative',
        selectionMode: 'all_eligible', experiment: { enabled: true, ratio: 1, maxClips: 1 } } };
    const parsed = { segments: clips.map(clip => ({ start: clip.start, end: clip.end, text: 'Complete source words' })) };
    try {
        const result = await selectExperimentBatch(clips, parsed, config, {}, { roomId: 'event' });
        expect(result.clips.map((clip: any) => clip.precisionExperiment.selected)).toEqual([true, true, false, false]);
        expect(result.summary.reason).toBe('configured_all_eligible');
        expect(generate).not.toHaveBeenCalled();
        const disabled = await selectExperimentBatch(clips, parsed, config, { ai: { text: { enabled: false } } }, { roomId: 'event' });
        expect(disabled.clips.every((clip: any) => !clip.precisionExperiment.selected)).toBe(true);
    } finally { generate.mockRestore(); }
});

test('one model request assigns the experiment and persists its usage without rendering controls', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-selection-'));
    const generator = require('../ai_text_generator');
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({
        text: JSON.stringify({ selected: [1, 2, 3, 4, 5].map(id => ({ id, reason: 'Clear improvement' })) }),
        meta: { usage: { input_tokens: 100, output_tokens: 40 }, attempts: [
            { provider: 'daiYu', model: 'fixture', apiModeUsed: 'responses', reasoningEffortSent: 'high' }
        ] }
    });
    const clips = Array.from({ length: 20 }, (_, i) => ({ start: i * 100, end: i * 100 + 60, title: 'Story' }));
    const parsed = { segments: clips.map(clip => ({ ...clip, text: 'Setup and ending' })) };
    const config = { ai: { enabled: true }, enhancements: { enabled: true, roomIds: ['room'],
        experiment: { enabled: true, ratio: 0.25, maxClips: 5 },
        budget: { mode: 'log_only', ledgerPath: path.join(directory, 'ledger.json') },
        stageDefaults: { provider: 'daiYu', model: 'fixture', apiMode: 'responses', reasoningEffort: 'high',
            maxTokens: 1000, maxInputTokens: 50000, timeoutMs: 1000, capabilities: { reasoningEfforts: ['high'], images: false } } } };
    try {
        const info = { roomId: 'room', sessionId: 'session', selectionCacheDirectory: path.join(directory, 'cache') };
        const result = await selectExperimentBatch(clips, parsed, config, {}, info);
        expect(result.clips.filter(clip => clip.precisionExperiment.selected)).toHaveLength(5);
        expect(result.summary.selectionLog.usage.input_tokens).toBe(100);
        expect((await selectExperimentBatch(clips, parsed, config, {}, info)).summary.selectionLog.cacheHit).toBe(true);
        expect(generate).toHaveBeenCalledTimes(1);
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('global no-AI configuration cannot be bypassed by enhancement stages', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'enhancement-disabled-'));
    const metadata = { uploadReady: true, output: { metadataPath: path.join(directory, 'clip.json') } };
    try {
        const result = await runEnhancements(metadata, { config: { ai: { enabled: false }, enhancements: { enabled: true, roomIds: ['room'] } },
            info: { roomId: 'room' } });
        expect(result.uploadReady).toBe(false);
        expect(result.qaResult).toMatchObject({ status: 'failed', error: 'AI is disabled; required QA cannot run' });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test.each(['passed', 'rejected'])('publication stage carries the final object contract through provider classification (%s)', async status => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'publication-stage-contract-'));
    const text = JSON.stringify({ status, checks: { content: true, attribution: true, subtitles: true, visuals: true, policy: status === 'passed' },
        issues: status === 'passed' ? [] : ['涉及明确排除内容'] });
    const generate = jest.spyOn(require('../ai_text_generator'), 'generateTextWithDaiYu').mockImplementation(async (_prompt, options) => {
        // Exercise the same output classifier used by the real HTTP provider adapter.
        require('../text/generated_output').assertGeneratedOutput(text, options, { status: 'completed' });
        return { text, meta: { usage: { input_tokens: 20, output_tokens: 15 }, attempts: [
            { provider: 'daiYu', model: 'fixture', apiModeUsed: 'responses', reasoningEffortSent: 'high' }
        ] } };
    });
    try {
        const result = await require('./enhancement_runner').requestStage({ provider: 'daiYu', model: 'fixture', apiMode: 'responses',
            reasoningEffort: 'high', maxTokens: 1000, maxInputTokens: 5000, timeoutMs: 1000,
            capabilities: { reasoningEfforts: ['high'], images: false } }, { mode: 'log_only', ledgerPath: path.join(directory, 'ledger.json') },
        { roomId: 'room', sessionId: 'session', outputContract: { key: 'checks', type: 'object', allowDomainRejected: true } },
        'publication-1', 'Review actual final artifacts', []);
        expect(result.text).toBe(text);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(generate.mock.calls[0][1]).toMatchObject({ structuredOutputKey: 'checks', structuredOutputType: 'object',
            structuredOutputAllowDomainRejected: true });
        expect(JSON.parse(fs.readFileSync(path.join(directory, 'ledger.json'), 'utf8')).rows[0].status).toBe('success');
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('disabled AI reports an explicit zero-selection reason without requesting a model', async () => {
    const model = jest.spyOn(require('../ai_text_generator'), 'generateTextWithDaiYu');
    try {
        const result = await selectExperimentBatch([{ start: 0, end: 60, title: 'Story' }],
            { segments: [{ start: 0, end: 60, text: 'Source' }] }, { ai: { enabled: false },
                enhancements: { enabled: true, roomIds: ['room'], experiment: { enabled: true, ratio: .25, maxClips: 5 } } }, {}, { roomId: 'room' });
        expect(result.summary.reason).toBe('ai_disabled');
        expect(result.summary.selected).toEqual([]);
        expect(model).not.toHaveBeenCalled();
    } finally { model.mockRestore(); }
});

test.each([1, 20])('creative selects at most one clip even for a batch of %s and does not require pauses', async count => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-selection-'));
    const generate = jest.spyOn(require('../ai_text_generator'), 'generateTextWithDaiYu').mockResolvedValue({
        text: '{"selected":[{"id":1,"reason":"表情反差值得放大"}]}', meta: { usage: { input_tokens: 50 }, attempts: [
            { provider: 'daiYu', model: 'fixture', apiModeUsed: 'responses', reasoningEffortSent: 'high' }
        ] } });
    const clips = Array.from({ length: count }, (_, i) => ({ start: i * 60, end: (i + 1) * 60, title: '完整故事' }));
    const config = { ai: { enabled: true }, enhancements: { enabled: true, workflow: 'creative', roomIds: ['room'],
        experiment: { enabled: true, ratio: .25, maxClips: 5 }, budget: { mode: 'log_only', ledgerPath: path.join(directory, 'ledger.json') },
        stageDefaults: { provider: 'daiYu', model: 'fixture', apiMode: 'responses', reasoningEffort: 'high', maxTokens: 1000,
            maxInputTokens: 50000, timeoutMs: 1000, capabilities: { reasoningEfforts: ['high'], images: false } } } };
    try {
        const result = await selectExperimentBatch(clips, { segments: clips.map(clip => ({ ...clip, text: '没有静音的完整故事' })) },
            config, {}, { roomId: 'room', selectionCacheDirectory: path.join(directory, 'cache') });
        expect(result.summary.maxSelected).toBe(1);
        expect(result.summary.error).toBeUndefined();
        expect(result.clips.filter(row => row.precisionExperiment.selected)).toHaveLength(1);
        expect(generate.mock.calls[0][0]).toContain('silence removal is not required');
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
});
