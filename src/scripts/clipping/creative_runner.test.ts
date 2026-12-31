export {};
const fs = require('fs'), os = require('os'), path = require('path'), sharp = require('sharp');
const { runCreativeEnhancement, requestedLaugh } = require('./creative_runner');

test.each(['conversation', 'passed', 'quiet_impact', 'qa_rejected', 'render_failed', 'source_changed', 'sound_plan', 'sound_plan_circle', 'crop_repaired', 'crop_still_unsafe', 'many_moments', 'tutorial', 'performance', 'spatial_repaired', 'spatial_repair_twice', 'cover_protected', 'cover_allowed', 'cover_allowed_qa_rejected', 'visual_qa_repaired', 'visual_qa_inline', 'visual_qa_invalid', 'visual_qa_persistent', 'focus_qa_repaired', 'content_only', 'content_only_forced', 'content_only_discarded_moments', 'content_only_topic_plan', 'context_only'])('creative pipeline %s binds the final artifact or returns the exact ordinary media/copy', async outcome => {
    const contentOnly = outcome.startsWith('content_only');
    const library = outcome === 'conversation';
    const topicPlan = outcome === 'content_only_topic_plan';
    const profileCase = contentOnly || ['tutorial', 'performance', 'conversation'].includes(outcome);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-runner-'));
    const sourcePath = path.join(dir, 'source.mp4'), sourceSrt = path.join(dir, 'source.srt');
    const output = { mediaPath: path.join(dir, 'clip.mp4'), srtPath: path.join(dir, 'clip.srt'),
        coverPath: path.join(dir, 'clip.jpg'), metadataPath: path.join(dir, 'clip.json'), burnedSubtitles: true };
    const jpeg = await sharp({ create: { width: 320, height: 180, channels: 3, background: '#325575' } }).jpeg().toBuffer();
    for (const file of [sourcePath, sourceSrt, output.mediaPath, output.srtPath]) fs.writeFileSync(file, 'fixture');
    fs.writeFileSync(output.coverPath, jpeg);
    const original = { uploadReady: true, window: { start: 100, end: 160, duration: 60, index: 2 },
        copy: { title: '发现画面中的重点', coverText: '看这里', description: '这里有东西' }, output,
        precisionExperiment: { selected: true, reason: '具体反应' } };
    const context: any = { config: { enhancements: { creative: { soundEffects: true, filters: true }, stageDefaults: { maxTokens: 8000 }, budget: {} } },
        info: { roomId: 'room' }, parsed: { segments: [{ start: 101, end: 106, text: '等一下，这里有东西' }] }, danmaku: [],
        source: { kind: 'video', mediaPath: sourcePath }, options: { srtPath: sourceSrt }, clip: {}, subtitleEvidence: {},
        topic: {
            calculateSubtitleStyle: require('../topic_clipper').calculateSubtitleStyle,
            buildBurnAssContentFromSrt: require('../topic_clipper').buildBurnAssContentFromSrt,
            runFfmpeg: jest.fn(async args => {
                if (args.at(-1).endsWith('.jpg')) fs.writeFileSync(args.at(-1), jpeg);
                if (args.at(-1).endsWith('.pcm')) {
                    const samples = new Float32Array((topicPlan ? 25.34 : contentOnly ? 33 : 60) * 16000 * 2), rendered = args.at(-1).includes('audio-rendered');
                    for (let i = 0; i < samples.length; i++) {
                        const t = Math.floor(i / 2) / 16000;
                        samples[i] = .1 * Math.sin(2 * Math.PI * 200 * t) + (rendered && !library && !contentOnly && outcome !== 'context_only' && t >= 5.2 && t < 7 ? .015 * Math.sin(2 * Math.PI * 900 * t) : 0);
                    }
                    fs.writeFileSync(args.at(-1), Buffer.from(samples.buffer));
                }
            }),
            cutClipMedia: jest.fn(async (_source, window, srt, target, options) => {
                if (outcome === 'render_failed') throw new Error('encoder unavailable');
                expect(window).toEqual(original.window);
                if (profileCase) { expect(srt).toContain('.edited.srt'); expect(options.creativePlan.music).toBeUndefined(); }
                else expect(srt).toBe(output.srtPath);
                expect(options.creativePlan.effects).toHaveLength(contentOnly || outcome === 'context_only' ? 0 : outcome === 'many_moments' ? 8 : 1);
                if (outcome === 'crop_repaired') {
                    expect(options.creativePlan.effects[0].zoom).toBeUndefined();
                    expect(options.creativePlan.effects[0].filter).toBe('monochrome');
                }
                if (outcome.startsWith('sound_plan')) expect(options.creativePlan.effects[0].sound).toEqual({ id: 'audience_laugh', offsetSeconds: 2.2, levelDb: -8 });
                fs.writeFileSync(target, 'edited artifact'); return { path: target, burnedSubtitles: true, creativeEffectsApplied: options.creativePlan.effects.length };
            }),
            generateClipCover: jest.fn(async (_video, _copy, _dir, options) => { fs.writeFileSync(options.outputPath, jpeg); return options.outputPath; }),
            resolveFfprobePath: () => 'ffprobe',
            getVideoResolution: jest.fn(async () => ({ width: 1920, height: 1080 }))
        } };
    if (['quiet_impact', 'visual_qa_inline', 'visual_qa_invalid'].includes(outcome)) {
        Object.assign(original, { mode: 'own_stream_fun_review' });
        context.config.automaticPublication = { mode: 'auto', roomIds: ['room'] };
        if (outcome === 'quiet_impact') context.config.enhancements.creative.variety = true;
    }
    if (library) {
        const png = await sharp(jpeg).png().toBuffer(), manifest = path.join(dir, 'catalog.json');
        const sticker = { id: 'reaction', kind: 'sticker', label: '灵光一现', tags: ['发现重点'], file: 'reaction.png',
            sha256: require('crypto').createHash('sha256').update(png).digest('hex'), creator: 'test', license: 'test',
            sourceUrl: 'https://test.invalid/source', downloadUrl: 'https://test.invalid/file', licenseUrl: 'https://test.invalid/license' };
        fs.writeFileSync(path.join(dir, sticker.file), png);
        fs.writeFileSync(manifest, JSON.stringify({ version: 1, cacheDirectory: dir, assets: [sticker] }));
        context.config.enhancements.creative.assetManifest = manifest;
        Object.assign(context.options, { creativeOriginalPace: true, creativeLibraryStickers: true });
    }
    if (outcome.startsWith('sound_plan')) {
        const bytes = Buffer.from('fixture audio'), assetManifest = path.join(dir, 'assets.json');
        fs.writeFileSync(path.join(dir, 'laugh.wav'), bytes);
        fs.writeFileSync(assetManifest, JSON.stringify({ version: 1, cacheDirectory: dir, assets: [{
            id: 'audience_laugh', kind: 'sound', file: 'laugh.wav', label: 'laugh', usage: 'reaction',
            sha256: require('crypto').createHash('sha256').update(bytes).digest('hex'), creator: 'fixture', license: 'fixture',
            sourceUrl: 'https://example.test/source', licenseUrl: 'https://example.test/license', downloadUrl: 'https://example.test/laugh.wav', sampleStart: 0, sampleSeconds: 1.8
        }] }));
        context.config.enhancements.creative = { soundEffects: true, variety: true, assetManifest };
    }
    if (outcome === 'many_moments') {
        context.config.enhancements.creative.maxMoments = 8;
        context.parsed.segments[0].end = 159;
    }
    const spatialCase = outcome.startsWith('spatial_');
    if (spatialCase) context.config.enhancements.creative.focusPlacement = 'source';
    if (outcome === 'sound_plan_circle') Object.assign(context.config.enhancements.creative, { focusPlacement: 'source', faceInsetDiameter: .6 });
    const coverCase = outcome.startsWith('cover_'), coverAllowed = outcome.startsWith('cover_allowed');
    if (coverCase) Object.assign(context.config.enhancements.creative, { focusPlacement: 'source', faceInsetDiameter: .6, allowCoverFaceOverlap: coverAllowed });
    if (profileCase) {
        context.config.enhancements.creative.style = 'compact';
        context.parsed.segments = [{ start: 100, end: contentOnly ? 130 : 160, text: '完整的说明或表演内容' }];
        context.topic.parseTopicSrt = () => ({ segments: [{ start: 0, end: contentOnly ? 30 : 60, text: '完整的说明或表演内容' }] });
        context.subtitleEvidence = { byId: new Map() };
        if (outcome === 'tutorial') {
            const cache = path.join(dir, 'previous'), scratch = path.join(cache, 'temp', 'clip-creative');
            fs.mkdirSync(scratch, { recursive: true });
            const profile = { kind: 'tutorial', tone: 'neutral', density: 'light', preserveContinuity: false, music: 'none', laughter: false, reason: '讲解步骤' };
            const draft = { profile, keep: [{ fromCue: 'C1', toCue: 'C1', role: 'explanation', reason: '完整说明' }] };
            const timeline = require('./creative_timeline').validateStoryPlan(draft, [{ id: 'C1', start: 0, end: 60, text: '完整的说明或表演内容' }], 60, [], profile);
            fs.writeFileSync(path.join(cache, 'clip.json'), JSON.stringify({ qaResult: { status: 'passed' },
                editorialProfile: { ...profile, tone: 'comic', music: 'playful', laughter: true }, creativePlan: { timeline },
                creativeResult: { history: [{ stage: 'story', timeline, qa: { approved: true, issues: [] } }] } }));
            fs.writeFileSync(path.join(scratch, 'story-response.json'), JSON.stringify({ text: JSON.stringify(draft) }));
            context.options.creativeResumeDirectory = cache;
        }
    }
    if (topicPlan) {
        context.config.enhancements.creative.style = 'accent';
        context.parsed.segments = [{ start: 100, end: 110, text: '最初的例子' },
            { start: 120, end: 125, text: '没有进展的等待' }, { start: 145, end: 157, text: '后续回应和完整结论' }];
        context.topic.parseTopicSrt = () => ({ segments: context.parsed.segments.map(c => ({ ...c, start: c.start - 100, end: c.end - 100 })) });
        context.subtitleEvidence = require('./subtitle_evidence').buildSubtitleEvidence(context.parsed.segments, { groupSegments: false });
        context.clip.topicEditPlan = require('./topic_edit_plan').normalizePlan({
            ranges: ['keep', 'drop', 'keep'].map((action, index) => ({ startCueId: `G${index + 1}`, endCueId: `G${index + 1}`,
                action, role: index === 2 ? 'closing' : 'setup', reason: '原始选材计划' })), continuation: 'source_end', nextCueId: '', closingReason: '源录播话题结束'
        }, { start: 100, end: 157, startCueId: 'G1', endCueId: 'G3' }, context.subtitleEvidence);
    }
    if (outcome === 'context_only') {
        context.options.creativeContextQuestion = { version: 1, kind: 'audience_question', time: 90, text: '你喜欢什么题材？', end: 6 };
        context.options.creativeEditorialFeedback = '原观众提问补前情，不重复回答';
    }
    if (outcome === 'content_only_forced') {
        context.options.creativeContentOnly = true;
        context.options.creativeEditorialFeedback = '不要再叠加弹幕卡';
        Object.assign(context.config.enhancements.creative, { style: 'accent', variety: true, danmakuRequired: true, music: true });
    }
    const stages: string[] = [];
    const dependencies = {
        requestStage: jest.fn(async (_config, _budget, info, phase, prompt, images) => {
            stages.push(phase);
            if (topicPlan && phase.includes('story') && !phase.includes('story-qa')) expect(prompt).toContain('把每个删口两侧的原话连读');
            if (outcome === 'context_only') expect(prompt).toContain('原观众提问补前情，不重复回答');
            let value;
            if (phase.includes('story-qa')) value = { approved: true, issues: [] };
            else if (phase.includes('story')) value = { profile: { kind: contentOnly ? 'tutorial' : outcome, tone: library ? 'comic' : 'neutral', density: 'light', preserveContinuity: outcome === 'performance',
                music: 'none', laughter: false, reason: '保留完整内容' }, keep: [{ fromCue: 'C1', toCue: 'C1', role: outcome === 'performance' ? 'performance' : 'explanation', reason: '完整说明' },
                    ...(topicPlan ? [{ fromCue: 'C3', toCue: 'C3', role: 'closing', reason: '后续结论' }] : [])] };
            else if (phase.includes('moments')) {
                expect(info.outputContract.key).toBe('moments');
                value = { moments: outcome === 'content_only' ? [] : outcome === 'many_moments' ? Array.from({ length: 8 }, (_, i) =>
                    ({ start: 3 + i * 6, end: 4.5 + i * 6, speechIds: ['S1'], reason: '发现重点' }))
                    : [{ start: topicPlan ? 2 : 3, end: topicPlan ? 9 : 5, speechIds: ['S1'], reason: '发现重点' }] };
            } else if (phase.includes('visual-plan')) {
                const cropCase = ['crop_repaired', 'crop_still_unsafe'].includes(outcome);
                const repair = phase.includes('repair');
                if (cropCase && repair) {
                    expect(prompt).toContain('M1.zoom.safeToCrop');
                    expect(prompt).toContain('zoom=null');
                }
                value = { effects: [{ momentId: 'M1', frameIds: ['M1F0', 'M1F1', 'M1F2'], visualConfirmed: true,
                    reason: '三帧清楚显示重点', filter: cropCase || outcome.startsWith('visual_qa_') ? 'monochrome' : null,
                    zoom: outcome === 'crop_repaired' && repair ? null
                        : { scale: 1.3, x: .5, y: .4, target: 'detail', safeToCrop: !cropCase } }] };
                if (outcome === 'sound_plan_circle') {
                    value.effects[0].zoom = null;
                    value.effects[0].faceInset = { sourceBox: { x: .32, y: .22, width: .17, height: .25 },
                        placement: 'source', clearOfAction: true };
                }
                if (outcome === 'focus_qa_repaired') {
                    value.effects[0].filter = 'monochrome';
                    value.effects[0].focusInset = { target: 'detail', shape: 'rectangle', placement: 'source',
                        sourceBox: { x: .2, y: .2, width: .1, height: .1 }, magnification: 1.5, clearOfAction: true };
                    value.effects[0].zoom = null;
                }
                if (outcome === 'many_moments') {
                    expect(images).toHaveLength(2);
                    value.effects = Array.from({ length: 8 }, (_, i) => ({ ...value.effects[0], momentId: `M${i + 1}`,
                        frameIds: [0, 1, 2].map(n => `M${i + 1}F${n}`) }));
                }
                if (profileCase) value.effects[0] = { momentId: 'M1', frameIds: ['M1F0', 'M1F1', 'M1F2'], visualConfirmed: true, reason: '关键细节保持上下文',
                    focusInset: { target: 'detail', shape: 'rectangle', placement: 'source',
                        sourceBox: { x: .2, y: .2, width: .2, height: .1 }, magnification: 1.5, clearOfAction: true } };
                if (library) {
                    expect(prompt).toContain('"momentIds":["M1"]');
                    expect(prompt).not.toContain('sound 和 sticker 必须为 null');
                    value.effects[0] = { momentId: 'M1', frameIds: ['M1F0', 'M1F1', 'M1F2'], visualConfirmed: true,
                        reason: '发现重点的反应', sticker: { id: 'reaction', x: .25, y: .25, width: .2, motion: 'pop', clearOfSubject: true },
                        sound: { id: 'pop', offsetSeconds: 0, levelDb: -10 } };
                }
                if (contentOnly || outcome === 'context_only') value.effects = [];
                if (spatialCase) {
                    if (repair) {
                        expect(prompt).toContain('M1: Focus leaves no readable subtitle area');
                        expect(context.topic.cutClipMedia).not.toHaveBeenCalled();
                    }
                    value.effects[0].zoom = null;
                    value.effects[0].filter = 'monochrome';
                    if (!repair || (outcome === 'spatial_repair_twice' && !phase.includes('repair-2-'))) {
                        value.effects[0].focusInset = { target: 'person', shape: 'rectangle', placement: 'source',
                            sourceBox: { x: .3, y: .25, width: .4, height: .4 }, magnification: 2, clearOfAction: true };
                    }
                }
                if (coverCase) {
                    value.effects[0].zoom = null;
                    value.effects[0].faceInset = { sourceBox: { x: .75, y: .8, width: .1, height: .17 },
                        placement: 'source', diameter: .4, clearOfAction: true };
                }
            }
            else if (phase.includes('retain-face')) {
                expect(prompt).toContain('portraitBox');
                value = { faces: Array.from({ length: outcome === 'many_moments' ? 8 : 1 }, (_, i) => ({ momentId: 'M'+(i+1), clearOfAction: true, ...(outcome === 'passed'
                    ? { sourceBox: { x: .88, y: .68, width: .09, height: .18 }, portraitBox: { x: .8, y: .55, width: .2, height: .45 } }
                    : { sourceBox: null }) })) };
            }
            else if (phase.includes('sound-plan')) value = { sounds: [{ momentId: 'M1', id: 'audience_laugh', offsetSeconds: 2.2, levelDb: -8 }] };
            else if (phase.includes('qa-repair')) {
                expect(prompt).toContain(outcome === 'focus_qa_repaired' ? '放大框没有对准目标' : '滤镜语气不协调');
                value = { repairs: [{ momentId: 'M1', remove: [outcome === 'focus_qa_repaired' ? 'focusInset' : 'filter'] }] };
            }
            else {
                expect(prompt).toContain('先对照上排源画面区分原直播界面与后期效果');
                expect(prompt).toContain('后期放大、裁切使原界面遮住主体或截掉眼睛、嘴部和下巴，仍须拒绝');
                if (coverCase) {
                    expect(prompt.includes('用户已明确接受本次封面文字遮挡人脸')).toBe(coverAllowed);
                    const coverOptions = context.topic.generateClipCover.mock.calls[0][3];
                    expect(coverOptions.protectedBoxes).toHaveLength(coverAllowed ? 0 : 1);
                    expect(coverOptions.protectSubtitleBand).toBe(true);
                }
                if (outcome === 'many_moments') expect(images).toHaveLength(3);
                if (outcome === 'source_changed') fs.appendFileSync(sourceSrt, 'changed');
                value = { approved: !outcome.endsWith('qa_rejected'), checks: { meaning: true, focus: true, subtitles: true, restraint: true, impact: true }, issues: [] };
                if (outcome === 'quiet_impact') {
                    expect(prompt).toContain('允许符合内容的克制剪辑');
                    value.checks.impact = false;
                    value.suggestions = ['节奏可更活泼'];
                }
                if (outcome.startsWith('visual_qa_') && (!phase.includes('qa-final') || outcome === 'visual_qa_persistent')) {
                    value.approved = false; value.checks.restraint = false; value.issues = ['滤镜语气不协调'];
                    if (['visual_qa_inline', 'visual_qa_invalid'].includes(outcome)) {
                        expect(prompt).toContain('在同一结果另附repairs数组');
                        value.repairs = [{ momentId: 'M1', remove: [outcome === 'visual_qa_inline' ? 'filter' : 'sound'], reason: '滤镜语气不协调' }];
                    }
                }
                if (outcome === 'focus_qa_repaired' && !phase.includes('qa-final')) {
                    value.approved = false; value.checks.focus = false; value.issues = ['M1放大框没有对准目标'];
                }
                if (outcome === 'focus_qa_repaired' && phase.includes('qa-final')) {
                    const evidence = JSON.parse(fs.readFileSync(path.join(dir, 'temp/clip-creative/qa-final-input.json'), 'utf8'));
                    expect(evidence.appliedVisualRepairs).toEqual([{ repairs: [{ momentId: 'M1', remove: ['focusInset'] }] }]);
                    expect(evidence.plan.effects[0].focusInset).toBeUndefined();
                    expect(evidence.plan.effects[0].filter).toBe('monochrome');
                    expect(prompt).toContain(JSON.stringify(evidence));
                    expect(prompt).toContain('仍须根据当前真实成片独立评估');
                }
            }
            return { text: JSON.stringify(value), meta: { ledgerId: 'id', usage: { input_tokens: 100 }, elapsedMs: 10 } };
        }),
        probeMedia: jest.fn(async () => ({ format: { duration: topicPlan ? 25.34 : contentOnly ? 33 : 60 }, streams: [
            { codec_type: 'video', start_time: 0 }, { codec_type: 'audio', start_time: 0 }] }))
    };
    try {
        const result = await runCreativeEnhancement(original, context, dependencies);
        if ((library || topicPlan || outcome === 'context_only') && result.creativeResult.status !== 'edited') throw new Error(result.creativeResult.reason);
        if (outcome.startsWith('visual_qa_')) expect(result.creativeResult.history.filter(row => row.stage === 'error')).toEqual([]);
        if (library || contentOnly || spatialCase || ['passed', 'quiet_impact', 'sound_plan', 'sound_plan_circle', 'crop_repaired', 'many_moments', 'tutorial', 'performance', 'cover_allowed', 'cover_protected', 'visual_qa_repaired', 'visual_qa_inline', 'visual_qa_invalid', 'focus_qa_repaired', 'context_only'].includes(outcome)) {
            if (topicPlan) {
                expect(result.audioQa.seams).toHaveLength(1);
                expect(context.topic.runFfmpeg.mock.calls.filter(([args]) => /qa-joins-\d+\.jpg$/.test(args.at(-1)))).toHaveLength(3);
            }
            expect(result.creativeResult.status).toBe('edited'); expect(result.qaResult.status).toBe('passed');
            if (library) {
                expect(result.creativePlan.effects[0].sticker.id).toBe('reaction');
                expect(result.creativePlan.assetDigests.reaction).toMatch(/^[a-f0-9]{64}$/);
                expect(await require('../workflow-runtime').loadWorkflow('clipping/enhancement').hasCurrentCreativeDecode(result)).toBe(true);
                expect(result.audioQa.status).toBe('passed');
                expect(require('./assetSourcing.ts').recentUses(dir)).toEqual([['reaction']]);
            }
            expect(result.qaResult.digests.video).toMatch(/^[a-f0-9]{64}$/);
            if (outcome === 'context_only') {
                expect(result.creativePlan.contextQuestion).toEqual(context.options.creativeContextQuestion);
                expect(result.audioQa.status).toBe('passed');
                expect(result.copy.description).toContain('前情提要（原直播观众弹幕提问）');
                expect(context.topic.runFfmpeg.mock.calls.filter(([args]) => /qa-context-\d+\.jpg$/.test(args.at(-1)))).toHaveLength(3);
            }
            if (contentOnly) {
                const reuseStrip = outcome === 'content_only_forced' || outcome === 'content_only';
                if (reuseStrip) {
                    expect(stages.some(stage => stage.includes('visual-plan'))).toBe(false);
                    expect(stages.some(stage => stage.includes('moments'))).toBe(outcome !== 'content_only_forced');
                    expect(result.creativePlan.effects).toEqual([]);
                    expect(result.qaResult.status).toBe('passed');
                }
                if (outcome === 'content_only_forced') {
                    expect(result.audioQa.status).toBe('passed');
                    expect(result.creativeResult.history.some(row => row.stage === 'audio_technical_qa')).toBe(true);
                }
                expect(result.editPlan.removed.length).toBeGreaterThan(0);
                const qaInput = JSON.parse(fs.readFileSync(path.join(dir, 'temp/clip-creative/qa-input.json'), 'utf8'));
                expect(qaInput.sourceFrames.map(row => row.time)).toEqual(qaInput.qaTimes);
                expect(qaInput.qaTimes).toEqual(topicPlan ? [.12, 12.67, 25.22] : [.12, 16.5, 32.88]);
                const files = context.topic.runFfmpeg.mock.calls.map(([args]) => args);
                if (reuseStrip) expect(files.some(args => /qa-source-\d+\.jpg$/.test(args.at(-1)))).toBe(false);
                const captures = files.filter(args => (reuseStrip ? /^source-\d+\.jpg$/ : /^qa-source-\d+\.jpg$/).test(path.basename(args.at(-1))));
                expect(captures).toHaveLength(3);
                captures.forEach((args, index) => expect(Number(args[args.indexOf('-ss') + 1]))
                    .toBeCloseTo((topicPlan ? [.12, 47.33, 59.88] : qaInput.qaTimes)[index], 6));
                if (topicPlan) {
                    expect(result.creativePlan.timeline.keep.at(-1).end).toBe(60);
                    expect(result.editPlan.keep.at(-1).end).toBe(160);
                    expect(fs.readFileSync(result.output.srtPath, 'utf8')).toContain('后续回应和完整结论');
                    expect(fs.readFileSync(result.output.srtPath, 'utf8')).not.toContain('没有进展的等待');
                }
            }
            else expect(result.editPlan.removed).toEqual([]);
            expect(result.output.mediaPath).toContain('.creative.mp4');
            expect(result.copy.description).toContain('精切实验模式');
            expect(result.copy.title).toBe(original.copy.title);
            expect(result.copy.description).toContain('【AI精切说明】');
            expect(await require('../workflow-runtime').loadWorkflow('clipping/enhancement').qaIsCurrent(result)).toBe(true);
            if (outcome === 'sound_plan_circle') expect(result.creativePlan.effects[0].faceInset.diameter).toBeGreaterThan(0);
            if (outcome.startsWith('sound_plan')) expect(result.copy.description).toContain('00:05.20-00:07.00 后期罐头笑声');
            if (outcome === 'visual_qa_repaired') expect(result.copy.description).not.toContain('黑白滤镜');
            if (outcome === 'focus_qa_repaired') {
                expect(context.topic.cutClipMedia).toHaveBeenCalledTimes(2);
                expect(result.creativePlan.effects[0].focusInset).toBeUndefined();
                expect(stages).toContain('creative-qa-final-2');
            }
        } else {
            expect(result.creativeResult.status).toBe('kept_original'); expect(result.precisionExperiment.selected).toBe(false);
            expect(result.copy).toEqual(original.copy); expect(result.output).toEqual(original.output);
            expect(result.qaRequired).toBeUndefined();
        }
        expect(result.uploadReady).toBe(true);
        expect(fs.readFileSync(output.mediaPath, 'utf8')).toBe('fixture');
        if (profileCase) {
            expect(result.output.srtPath).toContain('.edited.srt'); expect(result.editorialProfile.kind).toBe(contentOnly ? 'tutorial' : outcome);
            expect(result.creativePlan.music).toBeUndefined(); expect(result.creativePlan.effects.every(row => !row.sound)).toBe(true);
        } else expect(result.output.srtPath).toBe(output.srtPath);
        if (outcome === 'crop_still_unsafe') {
            expect(result.creativeResult.reason).toContain('M1.zoom.safeToCrop');
            expect(context.topic.cutClipMedia).not.toHaveBeenCalled();
        }
        if (outcome === 'tutorial') expect(stages.some(stage => stage.includes('story-qa'))).toBe(true);
        if (outcome.startsWith('visual_qa_')) {
            expect(context.topic.cutClipMedia).toHaveBeenCalledTimes(2);
            expect(dependencies.probeMedia).toHaveBeenCalledTimes(2);
            expect(context.topic.cutClipMedia.mock.calls[1][4].creativePlan.effects[0].filter).toBeUndefined();
            expect(context.topic.cutClipMedia.mock.calls[1][4].creativePlan.effects[0].zoom).toBeDefined();
            expect(result.creativeResult.history.filter(row => row.stage === 'qa')).toHaveLength(2);
        }
        if (outcome === 'passed') expect(result.creativePlan.effects[0].faceInset.portraitBox.width).toBe(.2);
        const expectsFaceCheck = ['passed', 'quiet_impact', 'qa_rejected', 'render_failed', 'source_changed', 'sound_plan', 'many_moments', 'visual_qa_repaired', 'visual_qa_inline', 'visual_qa_invalid', 'visual_qa_persistent'].includes(outcome);
        expect(stages.filter(stage => stage.includes('retain-face'))).toHaveLength(expectsFaceCheck ? 1 : 0);
        expect(stages.filter(stage => !stage.includes('retain-face'))).toHaveLength(outcome === 'content_only_forced' ? 3 : outcome === 'content_only' ? 4 : outcome === 'visual_qa_inline' ? 4 : outcome.startsWith('visual_qa_') || outcome === 'focus_qa_repaired' ? 5 : spatialCase ? outcome === 'spatial_repair_twice' ? 5 : 4 : outcome === 'tutorial' ? 4 : profileCase ? 5 : outcome === 'render_failed' ? 2 : ['sound_plan', 'sound_plan_circle', 'crop_repaired', 'crop_still_unsafe'].includes(outcome) ? 4 : 3);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 15000);

// The sound pass answers with an empty array often enough that a laugh the operator
// asked for by name has to be placed from the cue timeline instead of trusting it.
test('a laugh named in the feedback lands on the quoted cue end, not on the sound pass', () => {
    const assets = { audience_laugh: { kind: 'sound' }, sitcom_laugh: { kind: 'sound' } };
    const speech = [{ start: 6.139, end: 7.34, text: '这已经碰过了', id: 'C2' },
        { start: 74.709, end: 77.68, text: '我碰过了真的假的啊', id: 'C16' }];
    // The plan's moments carry id/start/end; draft effect rows only know momentId,
    // which is exactly the shape mismatch that silently skipped the override once.
    const moments = [{ id: 'M4', start: 57.878, end: 68.073 }, { id: 'M5', start: 71.472, end: 79.383 }];
    const placed = requestedLaugh(speech, moments, '本轮反馈：指定句子「我碰过了，真的假的啊」说完后加一次罐头笑声', assets);
    // Punctuation and the split between cues must not matter: the quote resolves to C16.
    expect(placed).toEqual({ momentId: 'M5', id: 'audience_laugh', offsetSeconds: 6.258, levelDb: -8,
        reason: '用户点名的笑声：我碰过了，真的假的啊 说完后接一次罐头笑声' });
    // A laugh must still land inside the moment it is attached to, never past its window.
    const late = requestedLaugh([{ start: 79.3, end: 79.9, text: '我碰过了真的假的啊' }],
        [{ id: 'M5', start: 71.472, end: 79.383 }], '「我碰过了真的假的啊」', assets);
    expect(late.offsetSeconds).toBeLessThanOrEqual(9.311);
    // Nothing to quote, or no laugh asset on disk, means no invented beat.
    expect(requestedLaugh(speech, moments, '加一次罐头笑声', assets)).toBeNull();
    expect(requestedLaugh(speech, moments, '「我碰过了真的假的啊」', {})).toBeNull();
    expect(requestedLaugh(speech, moments, '「不存在的一句」', assets)).toBeNull();
});
