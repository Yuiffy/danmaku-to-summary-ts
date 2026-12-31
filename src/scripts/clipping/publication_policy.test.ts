export {};
const { selectPublication, resolvePolicy } = require('./publication_policy');
const { originalClips, run } = require('./publication_cli');
const fs = require('fs'), os = require('os'), path = require('path');
const clips = [78, 94, 85, 92, 85, 600].map((score, index) => ({ start: index * 40, end: index * 40 + 20,
    duration: 20, title: `Story ${index + 1}`, candidateIndex: index + 10, score,
    selectionSource: index === 5 ? 'danmaku_heat' : 'model_global_rerank' }));
const config = { mode: 'curated', maxStandalone: 2 };
test('configured strict admission keeps only 90+ model candidates without granting upload authority', () => {
    for (const name of ['default', 'production']) {
        const policy = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config', `${name}.json`), 'utf8')).ownStreamClips.publicationPolicy;
        const candidates = [75, 89, 90, 94].map((score, index) => ({ ...clips[0], start: index * 40, score }));
        const result = selectPublication(candidates, policy, '25788785');
        expect(result.clips.map(row => row.score)).toEqual([90, 94]);
        expect(result.clips.every(row => !row.uploadReady && !row.publicationReview && !row.publicationDecision)).toBe(true);
        expect(policy.maxStandalone).toBe(5);
        expect(policy.hardLimit).toBe(true);
    }
});

test.each(['default', 'production'])('%s automatic clips use ordinary mode even with legacy creative settings', name => {
    const root = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config', name + '.json'), 'utf8'));
    const { getOwnStreamClipsConfig } = require('./own_config');
    const own = getOwnStreamClipsConfig(root, '25788785');
    const topics = require('./topic_config').getClipTopicsConfig(root);
    const campaigns = root.ownStreamClips.campaigns.filter(item => item.enabled).map(item =>
        getOwnStreamClipsConfig(root, item.roomIds[0], undefined, Date.parse(item.startsAt)));
    for (const config of [own, topics, ...campaigns]) {
        expect(config.editorialStyles).toMatchObject({ enabled: true, mode: 'ordinary', requirePrecision: false });
        expect(config.burnSubtitles).toBe(true);
        expect(config.automaticPublication?.mode).toBe('off');
    }
    expect(own.enhancements).toMatchObject({ enabled: true, workflow: 'creative' });
});

test('hard budget also caps standout scores and retains all deferred evidence', () => {
    const input = Array.from({ length: 8 }, (_, index) => ({ ...clips[0], score: 99, start: index * 40 }));
    const result = selectPublication(input, { mode: 'curated', minScore: 90, maxStandalone: 5, hardLimit: true }, '25788785');
    expect(result.clips).toHaveLength(5);
    expect(result.report.deferred).toHaveLength(3);
    expect(result.report.protectedOverflow).toBe(0);
});
test('applies an absolute floor and relative budget without confusing heat with editorial scores', () => {
    const result = selectPublication(clips, config, '25788785');
    expect(result.clips.map(clip => clip.title)).toEqual(['Story 2', 'Story 4']);
    expect(result.report.decisions.map(row => row.reason)).toEqual(['below_score', 'standout', 'batch_budget', 'standout', 'batch_budget', 'unscored']);
    expect(result.report.deferred.map(clip => clip.candidateIndex)).toEqual([10, 12, 14, 15]);
    expect(clips.every(clip => !clip.publication)).toBe(true);
});
test('standout clips overflow a soft budget and remain independent even when long', () => {
    const result = selectPublication(clips.map(clip => ({ ...clip, end: clip.start + 1200 })), { ...config, maxStandalone: 1 }, '25788785');
    expect(result.clips).toHaveLength(2); expect(result.report.protectedOverflow).toBe(1);
});
test('score mode has no count budget; ties in curated mode have stable chronological order', () => {
    expect(selectPublication(clips, { ...config, mode: 'score' }, '25788785').clips).toHaveLength(4);
    expect(selectPublication(clips, { ...config, maxStandalone: 3 }, '25788785').clips.map(clip => clip.title)).toEqual(['Story 2', 'Story 3', 'Story 4']);
});
test('missing scores, numeric strings and local fallback scores are deferred, not coerced to model scores', () => {
    const input = [{ score: null }, { score: '95' }, { score: NaN }, { score: 101 }, { score: 95, selectionSource: 'recall_pool_fallback' }]
        .map(row => ({ ...clips[1], ...row }));
    const result = selectPublication(input, config, '25788785');
    expect(result.clips).toEqual([]); expect(result.report.decisions.every(row => row.reason === 'unscored')).toBe(true);
});
test.each(['all', 'shadow'])('rollback/observation mode %s keeps original candidates including unscored ones', mode => {
    const result = selectPublication(clips, { ...config, mode }, '25788785');
    expect(result.clips).toHaveLength(clips.length);
    const restored = originalClips({ clips: result.clips, publication: result.report });
    if (mode === 'shadow') expect(restored).toEqual(clips);
});
test('missing configuration and other rooms retain legacy behavior', () => {
    expect(selectPublication(clips, {}, '25788785').clips).toEqual(clips);
    expect(selectPublication(clips, config, '22470216').clips).toEqual(clips);
});

test('all mode retains curated holds in the deferred report for Web review', () => {
    const input = [{ ...clips[0], curation: { status: 'covered' } }, clips[1]];
    const result = selectPublication(input, { ...config, mode: 'all' }, '25788785');
    expect(result.clips).toEqual([clips[1]]);
    expect(result.report.deferred).toHaveLength(1);
    expect(result.report.decisions[0]).toMatchObject({ selected: false, reason: 'curation_covered' });
    expect(result.report.deferred[0]).toMatchObject({ ...input[0], publication: result.report.decisions[0] });
});
test('global rank score wins over a more generous detail score and empty selections are valid', () => {
    const result = selectPublication([{ ...clips[1], score: 99, globalSelection: { score: 74 } }], config, '25788785');
    expect(result.clips).toEqual([]);
    expect(result.report.decisions[0]).toMatchObject({ score: 74, reason: 'below_score' });
    expect(selectPublication([], config, '25788785').report.inputCount).toBe(0);
});
test('chunked selection compares its original model score, not the ranking offset', () => {
    const input = [{ ...clips[0], score: 176, modelScore: 76, selectionSource: 'model_chunked' },
        { ...clips[1], score: 182, modelScore: 82, selectionSource: 'model_chunked' }];
    const result = selectPublication(input, config, '25788785');
    expect(result.report.decisions.map(row => row.score)).toEqual([76, 82]);
    expect(result.clips.map(clip => clip.title)).toEqual(['Story 2']);
});
test.each([{ mode: 'typo' }, { minScore: NaN }, { minScore: 95, standoutScore: 90 }, { maxStandalone: 0 }, { roomIds: [] }])('rejects invalid settings %j', raw => {
    expect(() => resolvePolicy(raw, '25788785')).toThrow();
});
test('preview and explicit restoration preserve candidates and never modify the source plan', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'publication-cli-'));
    const planFile = path.join(directory, 'PLAN.json'), output = path.join(directory, 'preview.json');
    try {
        fs.writeFileSync(planFile, JSON.stringify({ roomId: '25788785', source: {}, clips }));
        const before = fs.readFileSync(planFile, 'utf8');
        const preview = await run({ command: 'preview', plan: planFile, output, 'max-standalone': '2' }, { rootConfig: {} });
        expect(preview.publication.recommendedCount).toBe(2);
        const restored = await run({ command: 'restore', plan: output, indices: '1,5', output: path.join(directory, 'restored.json') });
        expect(restored.clips).toEqual([clips[0], clips[4]]);
        const repeat = await run({ command: 'preview', plan: output, output: path.join(directory, 'repeat.json') }, { rootConfig: {} });
        expect(repeat.publication.inputCount).toBe(clips.length);
        const restoredPreview = await run({ command: 'preview', plan: path.join(directory, 'restored.json'),
            output: path.join(directory, 'restored-preview.json') }, { rootConfig: {} });
        expect(restoredPreview.publication.inputCount).toBe(2);
        expect(fs.readFileSync(planFile, 'utf8')).toBe(before);
        await expect(run({ command: 'preview', plan: planFile, output }, { rootConfig: {} })).rejects.toThrow('already exists');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('recall backup restoration keeps original candidate identity and schedules detail planning without granting publication',async()=>{
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'recall-restore-'));
    try {
        const file=path.join(directory,'PLAN.json'),candidate={index:8,start:100,end:150,event:'未选话题'};
        fs.writeFileSync(file,JSON.stringify({source:{mediaPath:'source.mp4'},clips:[],aiStatus:{ranking:{sourceSha256:'fixture',skipped:[{candidateIndex:8,candidate}]}}}));
        const result=await run({command:'restore',plan:file,'recall-indices':'8',output:path.join(directory,'restored.json')});
        expect(result.recallCandidates).toEqual([candidate]);expect(result.requiresDetailPlanning).toBe(true);
        expect(result.clips).toEqual([]);expect(result.uploadReady).toBeUndefined();
        await expect(run({command:'restore',plan:file,'recall-indices':'9',output:path.join(directory,'missing.json')})).rejects.toThrow('unavailable');
    } finally{fs.rmSync(directory,{recursive:true,force:true});}
});
