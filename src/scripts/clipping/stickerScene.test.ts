export {};
const { creativeSettings, validateCreativePlan, assertRenderPlan, buildCreativeFilter, stickerAss } = require('./creative_plan');
const { effectAssetIds } = require('./creative_assets');
const { applyVisualQaRepair } = require('./creative_qa_repair');
const { bubbleGeometry } = require('./quoteBubble.ts');
const { placeSticker } = require('./stickerMotion.ts');
const { checkQuotePlacement } = require('./stickerScene.ts');
const { shouldConvertAvatarZoom } = require('./creative_preflight');

const settings = creativeSettings({ style: 'compact', soundEffects: true });
const moments = [{ id: 'M1', start: 1, end: 3.5, reason: 'point' }];
const assets = { prop: { id: 'prop', kind: 'sticker' }, sui: { id: 'sui', kind: 'sticker', tags: ['岁己', '装扮:JK'] },
    hand: { id: 'hand', kind: 'sticker', animation: 'green_hand', sampleStart: 16.96, sampleSeconds: 2.6 } };
const evidence = { audience: ['这么多吗'] };
const confirmed = { momentId: 'M1', visualConfirmed: true, frameIds: ['M1F0', 'M1F1', 'M1F2'], reason: 'confirmed' };
const zoom = { scale: 1.8, x: .405, y: .46, target: 'avatar', safeToCrop: true, framing: 'fill',
    targetBox: { x: .40, y: .26, width: .22, height: .38 } };
const prop = { id: 'prop', x: .18, y: .4, width: .25, heightLimit: .7, motion: 'pop', delay: 0, duration: 2.5 };
const hand = { id: 'hand', x: .35, y: 1, width: .22, heightLimit: .86, motion: 'rise', delay: .24, duration: 2.26 };
const scene = (...layers) => ({ kind: 'composition', clearOfSubject: true, layers });
const compile = (row, opts = settings) => validateCreativePlan({ effects: [{ ...confirmed, ...row }] }, moments, 'room', 10, opts, assets, evidence);

test('a staged shot keeps its full frame, layer order, measured delays and a keyed video hand with a grounded wrist', () => {
    const plan = compile({ zoom, sticker: scene(prop, hand), sound: 'pop_triple' });
    const row = plan.effects[0];
    expect(effectAssetIds(row)).toEqual(['prop', 'hand', 'pop_triple']);
    const bindings = { '0:layer0': { inputIndex: 1, asset: assets.prop }, '0:layer1': { inputIndex: 2, asset: assets.hand } };
    const graph = buildCreativeFilter(plan, { width: 960, height: 540 }, 0, 10, 's.ass', '', bindings);
    expect(graph).not.toContain('pad=960:540');
    expect(graph).toContain('format=yuva420p,scale=');
    expect(graph).toContain('[2:v:0]trim=start=16.96:duration=2.6');
    expect(graph).toContain('chromakey=0x64DB08');
    expect(graph).toContain('[pv0_0][png0_1]overlay');
    expect(graph).toContain("y='H-h+0':enable='gte(t,1.24)*lt(t,3.5)'");
    expect(graph).toContain('between((t-0.56)');
    expect(graph.indexOf('chromakey')).toBeLessThan(graph.indexOf('subtitles='));
    expect(() => buildCreativeFilter(plan, { width: 960, height: 540 }, 0, 10, 's.ass', '', {})).toThrow('composition input');
    row.sticker.layers[0].x = .61;
    expect(() => assertRenderPlan(plan, 10, settings, assets)).toThrow('overlaps the face');
});

test.each([{ id: 'x.png' }, { id: 'sui' }, { id: 'sui', outfit: '地雷', outfitEvidence: 'M1F0蝴蝶结' },
    { x: .6 }, { x: .04 }, { y: .92 }, { heightLimit: 1 }, { duration: 2.51 }, { delay: -2 },
    { motion: 'overlay' }, { id: 'hand', motion: 'slide' }, { delay: '0' }])('invalid layer rejected before render %j', patch => {
    expect(() => compile({ zoom, sticker: scene({ ...prop, ...patch }) })).toThrow(/layer/);
});

test('layered stickers require a known safe crop, a bounded count, and independent outfit evidence', () => {
    expect(() => compile({ sticker: scene(prop) })).toThrow(/crop/);
    expect(() => compile({ zoom, sticker: scene(...Array(11).fill(prop)) })).toThrow(/composition/);
    expect(() => compile({ zoom, sticker: scene(hand, hand) })).toThrow(/layer/);
    const sticker = scene({ ...prop, id: 'sui', outfit: 'JK', outfitEvidence: 'M1F1格纹领结与交叉发夹', path: 'external.png' });
    const layer = compile({ zoom, sticker }).effects[0].sticker.layers[0];
    expect(layer.outfit).toBe('JK');
    expect(layer.path).toBeUndefined();
    const repair = applyVisualQaRepair({ effects: [{ ...confirmed, zoom, sticker, sound: 'ding' }] },
        { repairs: [{ momentId: 'M1', remove: ['zoom'] }] });
    expect(repair.effects[0]).toMatchObject({ zoom: null, sticker: null, sound: 'ding' });
});

test('quote bubble enters with one audible drop, respecting a silent profile, a selected sound and adjacent cues', () => {
    const danmaku = { text: '这么多吗', style: 'bubble', side: 'right', y: .12 };
    const plan = compile({ danmaku });
    expect(plan.effects[0].sound).toEqual({ id: 'bubble_pop', levelDb: -6, offsetSeconds: 0 });
    expect(compile({ danmaku }, creativeSettings()).effects[0].sound).toBeUndefined();
    expect(compile({ danmaku, sound: 'ding' }).effects[0].sound).toBe('ding');
    expect(compile({ danmaku: { text: danmaku.text, style: 'scroll' } }).effects[0].sound).toBeUndefined();
    const other = { ...confirmed, momentId: 'M2', frameIds: ['M2F0', 'M2F1', 'M2F2'], danmaku };
    const busy = validateCreativePlan({ effects: [{ ...confirmed, sound: { id: 'ding', offsetSeconds: 2.53 } }, other] },
        [...moments, { ...moments[0], id: 'M2', start: 3.66, end: 5.0 }], 'room', 10, settings, assets, evidence);
    expect(busy.effects[1].sound).toBeUndefined();
    expect(() => compile({ danmaku: { ...danmaku, side: 'outside' } })).toThrow(/side/);
    expect(() => compile({ sound: 'bubble_pop' })).toThrow(/sound/);
    plan.effects[0].sound.offsetSeconds = .01;
    expect(() => assertRenderPlan(plan, 10, settings, assets)).toThrow(/matching entrance/);
});

test('breaks a long question between phrases without losing the original space', () => {
    const text = '一般远航的船上会养一只小绵羊 小岁知道是干嘛用的吗';
    const card = bubbleGeometry({ text, side: 'center', y: .06, size: .94 }, 1920, 1080);
    expect(card.lines.join('')).toBe(text);
    expect(card.lines[0]).toBe(text.split(' ')[0]);
});

test.each([['直播间就18个人？', '18'], ['chrome是市占率最高', 'chrome'], ['现在是9:9平局', '9:9']])(
    'quote keeps a short number or word together in %s', (text, token) => {
        for (const width of [1280, 1920]) {
            const card = bubbleGeometry({ text, side: 'right', y: .18, size: 1.06 }, width, width * 9 / 16);
            expect(card.lines.join('')).toBe(text);
            expect(card.lines.some((line: string) => line.includes(token))).toBe(true);
            expect(card.w).toBeLessThanOrEqual(width * .32);
        }
    });

test('quote, dot and tail share a safe envelope and the quote cannot inject ASS', () => {
    const d = { text: '那你没有帮他删掉吗', style: 'bubble', y: .45, side: 'left' };
    const b = bubbleGeometry(d, 1920, 1080);
    expect(b.lines.join('')).toBe(d.text);
    expect(b.lines).toHaveLength(2);
    expect(b.size).toBeGreaterThanOrEqual(80);
    expect(b.y + b.h + b.tail).toBeLessThanOrEqual(.77 * 1080);
    expect(b.x + b.w).toBeLessThan(.355 * 1920);
    const right = bubbleGeometry({ ...d, side: 'right' }, 1920, 1080);
    expect(right.x + b.x + b.w).toBe(1920);
    const ass = stickerAss({ effects: [{ start: 1, end: 3, danmaku: { ...d, text: '{\\b1}别挡脸' } }] }, 1920, 1080);
    expect(ass).not.toContain('{\\b1}');
    expect(ass.replace(/\\N/g, '')).toContain('｛＼b1｝');
    expect(ass.match(/\\move\(/g)).toHaveLength(7);
    const sticker = placeSticker(prop, { left: 710, top: 240, outputWidth: 510, outputHeight: 450 }, 1920, 1080, false, b);
    expect(sticker.anchorSide).toBe('right');
});

test('a quote clears the projected face, props and their entrance paths in a staged shot', () => {
    const screen = { width: 1920, height: 1080 };
    const card = bubbleGeometry({ text: '这么多吗', y: .1, side: 'left' }, 1920, 1080);
    expect(() => checkQuotePlacement(card, screen, zoom, [prop])).toThrow('overlaps sticker layer');
    expect(() => checkQuotePlacement({ ...card, x: 980 }, screen, zoom)).toThrow('overlaps the face');
    const late = { ...prop, y: (card.y + card.h + card.tail + card.size * .25) / 1080 + .15,
        heightLimit: .30, delay: .3 };
    expect(() => checkQuotePlacement(card, screen, zoom, [late])).not.toThrow();
    expect(() => checkQuotePlacement(card, screen, zoom, [{ ...late, delay: 0 }])).toThrow('overlaps sticker');
    const small = { ...zoom, targetBox: { x: .35, y: .3, width: .095, height: .11 } };
    const auto = { avatarMode: 'auto', focusPlacement: 'source' };
    expect(shouldConvertAvatarZoom({ zoom: small }, auto, { kind: 'mixed' }, screen)).toBe(true);
    expect(shouldConvertAvatarZoom({ zoom: small, sticker: scene(prop) }, auto, { kind: 'mixed' }, screen)).toBe(false);
});

test('the keyed wrist uses the height accepted by placement even when it must shrink under a quote', () => {
    const box = { left: 700, outputWidth: 540, top: 90, outputHeight: 620 };
    const placed = placeSticker(hand, box, 1920, 1080, true, { x: 0, y: 40, w: 1920, h: 275, tail: 24 });
    expect(placed.heightLimit).toBeCloseTo(.72 * .86);
    const [source] = require('./stickerMotion.ts').stickerFilters('base', { inputIndex: 1, asset: assets.hand },
        0, { start: .25, end: 1.7, sticker: { ...placed, motion: 'pop' } }, 1920, 1080);
    expect(source).toContain('scale=446:668:force_original_aspect_ratio=decrease');
});

test('removing a quote removes only its matching sound', () => {
    const repair = sound => applyVisualQaRepair({ effects: [{ ...confirmed, danmaku: { style: 'bubble' }, sound }] },
        { repairs: [{ momentId: 'M1', remove: ['danmaku'] }] }).effects;
    expect(repair({ id: 'bubble_pop', offsetSeconds: 0 })).toEqual([]);
    expect(repair('bubble_pop')).toEqual([]);
    expect(repair('ding')).toMatchObject([{ sound: 'ding' }]);
});
