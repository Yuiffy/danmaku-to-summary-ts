const visual = require('./stream_game_visual');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { getGameConfig } = require('./stream_game_plan');
const { mediaSettings } = require('./stream_game_verification');

describe('independent full gameplay timeline', () => {
  test('a partial FLV scan preserves cached frames and seeks only missing timestamps', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-scan-'));
    try {
      const samples = Array.from({ length: 13 }, (_, i) => ({ time: i * 120, path: path.join(directory, i + '.jpg') }));
      const jpeg = await sharp({ create: { width: 480, height: 270, channels: 3, background: '#000000' } }).jpeg().toBuffer();
      fs.writeFileSync(samples[0].path, jpeg);
      const scanFlv = jest.fn(async (_source: string, missing: typeof samples) => {
        for (const frame of missing.slice(0, -1)) fs.writeFileSync(frame.path, jpeg);
      });
      const extract = jest.fn(async (args: string[]) => fs.writeFileSync(args.at(-1), jpeg));
      const options = { mediaPath: 'test.flv', config: {}, extract, scanFlv };
      await visual.prepareTimelineFrames(samples, options);
      expect(scanFlv).toHaveBeenCalledWith('test.flv', samples.slice(1));
      for (const frame of samples) await visual.extractTimelineFrame(frame, options);
      expect(extract).toHaveBeenCalledTimes(1);
      expect(extract.mock.calls[0][0][2]).toBe('1440');
      await visual.prepareTimelineFrames(samples, options);
      expect(scanFlv).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('retries zero-output fast seek with preroll at the same evidence timestamp', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-frame-retry-'));
    try {
      const frame = { time: 3719.228, path: path.join(directory, 'frame.jpg') };
      const jpeg = await sharp({ create: { width: 480, height: 270, channels: 3, background: '#000000' } }).jpeg().toBuffer();
      const extract = jest.fn(async (args: string[], settings: { timeoutMs: number }) => {
        expect(settings.timeoutMs).toBe(180000);
        if (args.filter(value => value === '-ss').length === 2) fs.writeFileSync(frame.path, jpeg);
      });
      await visual.extractTimelineFrame(frame, { mediaPath: 'recording.flv', config: {}, extract });
      expect(extract).toHaveBeenCalledTimes(2);
      expect(extract.mock.calls[1][0].slice(0, 9)).toEqual(['-y', '-ss', '3709.228', '-i', 'recording.flv', '-ss', '10', '-frames:v', '1']);
      await visual.extractTimelineFrame(frame, { config: {}, extract });
      expect(extract).toHaveBeenCalledTimes(2);
      // A valid black JPEG can be smaller than 1 KB; bytes alone do not identify missing frames.
      const small = await sharp(jpeg).jpeg({ quality: 5, mozjpeg: true }).toBuffer();
      expect(small.length).toBeLessThan(1000);
      fs.writeFileSync(frame.path, small);
      await visual.extractTimelineFrame(frame, { config: {}, extract });
      expect(extract).toHaveBeenCalledTimes(2);
      fs.unlinkSync(frame.path);
      await expect(visual.extractTimelineFrame(frame, { mediaPath: 'recording.flv', config: {}, extract: async () => {} })).rejects.toThrow(/after exact-time retry/);
      const timeout = new Error('ffmpeg timed out after 180000ms');
      await expect(visual.extractTimelineFrame(frame, { mediaPath: 'recording.flv', config: {}, extract: async () => { throw timeout; } }))
        .rejects.toMatchObject({ message: 'Game timeline frame at 3719.228 seconds: ffmpeg timed out after 180000ms', cause: timeout });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test.each([
    [{}, { provider: 'daiYu', apiMode: 'openai_chat', model: 'sub-model' }],
    [{ ai: { frameModel: 'frame-model' } }, { provider: 'daiYu', apiMode: 'openai_chat', model: 'frame-model' }],
    [{ visual: { provider: 'tuZi', apiMode: 'gemini_native', model: 'explicit-visual-model' } },
      { provider: 'tuZi', apiMode: 'gemini_native', model: 'explicit-visual-model' }]
  ])('full timeline sends the resolved media route to its request adapter (%j)', async (gameSettings, expected) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-timeline-routing-'));
    try {
      const overrides = gameSettings as any;
      const root = { ai: { text: { daiYu: { textModel: 'sub-model' }, gemini: { model: 'paid-gemini' } } },
        streamGameClips: { ...overrides, ai: { timeoutMs: 1234, maxTokens: 3333, ...overrides.ai } } };
      const jpeg = await sharp({ create: { width: 480, height: 270, channels: 3, background: '#101010' } }).jpeg().toBuffer();
      const visualRequest = jest.fn(async (_prompt: string, inputs: any[], _root: any, settings: any) => {
        expect(settings).toEqual({ ...expected, timeoutMs: 600000 });
        expect(inputs.every(input => input.mimeType.startsWith('image/'))).toBe(true);
        return { text: JSON.stringify({ ranges: [{ first: 1, last: 2, kind: 'other', note: 'Talking scene' }] }) };
      });
      const plan = { source: { mediaPath: 'fixture.flv' }, duration: 1, streamerName: 'Host' };
      const extract = jest.fn(async (args: string[]) => fs.writeFileSync(args.at(-1), jpeg));
      const options = { config: root, mediaPath: 'fixture.flv', visualRequest, extract };
      const first = await visual.auditGameTimeline(plan, options, getGameConfig(root), { directory });
      expect(await visual.auditGameTimeline(plan, options, getGameConfig(root), { directory })).toEqual(first);
      expect(visualRequest).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledTimes(2);
      const expanded = { ...getGameConfig(root), games: [...getGameConfig(root).games,
        { id: 'another-game', name: '另一个游戏', aliases: ['另一个游戏'] }] };
      const updated = await visual.auditGameTimeline(plan, options, expanded, { directory });
      expect(updated.key).not.toBe(first.key);
      expect(visualRequest).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('uncertain samples use independent local ASR by default without sending audio to the image provider', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-sample-routing-'));
    try {
      const config = getGameConfig({}), source = { mediaPath: 'original.flv' };
      const timeline = { key: 'local-audio', samples: [{ index: 1, time: 60 }],
        ranges: [{ first: 1, last: 1, kind: 'uncertain', note: 'Need original context' }] };
      const transcribe = jest.fn(async () => ({ segments: [{ start: 2, end: 5, text: '昨天已经打完了今天只讨论' }] }));
      const visualRequest = jest.fn(async (prompt: string, inputs: any[], _root: any, settings: any) => {
        expect(settings).toMatchObject({ provider: 'daiYu', apiMode: 'openai_chat' });
        expect(inputs).toHaveLength(5);
        expect(inputs.every(input => input.mimeType === 'image/jpeg')).toBe(true);
        expect(prompt).toContain('ASR and images, NOT audio');
        expect(prompt).toContain('昨天已经打完了今天只讨论');
        return { text: JSON.stringify({ kind: 'other', heardWords: '昨天已经打完了', reason: 'Discussing earlier gameplay',
          frames: inputs.map((_input, index) => ({ index: index + 1, activity: 'other', description: 'Talking avatar' })) }) };
      });
      const result = await visual.resolveUncertainSamples(timeline, { source, duration: 120, streamerName: 'Host' },
        { config: {}, mediaPath: source.mediaPath, transcribe, visualRequest,
          extract: async (args: string[]) => fs.writeFileSync(args.at(-1), Buffer.alloc(1280)) }, config,
        { directory }, mediaSettings({}, config, 'visual'), path.join(directory, 'TIMELINE.json'));
      expect(result.ranges[0].kind).toBe('other');
      expect(result.temporalReviews[0]).toMatchObject({ version: 3, evidenceMethod: 'independent_local_asr' });
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(visualRequest).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test('resolves an uncertain sample well outside detected game windows without another media request', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-sample-outside-window-'));
    try {
      const config = getGameConfig({}), source = { mediaPath: 'original.flv' };
      const timeline = { key: 'outside-window', samples: [{ index: 1, time: 400 }],
        ranges: [{ first: 1, last: 1, kind: 'uncertain', note: 'No neighbouring visual verdict' }],
        localEvidence: { sceneCuts: [], deathCandidates: [] } };
      const visualRequest = jest.fn();
      const result = await visual.resolveUncertainSamples(timeline,
        { source, duration: 600, streamerName: 'Host', events: [{ start: 0, end: 100 }] },
        { config: {}, mediaPath: source.mediaPath, visualRequest, extract: jest.fn() }, config,
        { directory }, mediaSettings({}, config, 'visual'), path.join(directory, 'TIMELINE.json'));
      expect(result.ranges[0]).toMatchObject({ kind: 'other', gameId: null });
      expect(result.temporalReviews[0]).toMatchObject({ kind: 'other', index: 1 });
      expect(visualRequest).not.toHaveBeenCalled();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test('revises a temporal gameplay verdict contradicted by all five frame observations', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-sample-contradiction-'));
    try {
      const config = getGameConfig({}), source = { mediaPath: 'original.flv' };
      const timeline = { key: 'contradiction', samples: [{ index: 1, time: 60 }],
        ranges: [{ first: 1, last: 1, kind: 'uncertain', note: 'Need original context' }] };
      const evidence = { heardWords: '这个游戏怎么进货',
        frames: Array.from({ length: 5 }, (_, i) => ({ index: i + 1, activity: 'other', description: 'Talking avatar with chat' })) };
      const visualRequest = jest.fn(async () => ({ text: JSON.stringify({ ...evidence, kind: 'other', reason: 'Discussion before launch' }) }))
        .mockResolvedValueOnce({ text: JSON.stringify({ ...evidence, kind: 'gameplay', gameId: 'elden-ring', reason: 'Session game is known' }) });
      const result = await visual.resolveUncertainSamples(timeline, { source, duration: 120, streamerName: 'Host' },
        { config: {}, mediaPath: source.mediaPath, visualRequest,
          transcribe: async () => ({ segments: [{ start: 2, end: 5, text: evidence.heardWords }] }),
          extract: async (args: string[]) => fs.writeFileSync(args.at(-1), Buffer.alloc(1280)) }, config,
        { directory }, mediaSettings({}, config, 'visual'), path.join(directory, 'TIMELINE.json'));
      expect(visualRequest).toHaveBeenCalledTimes(2);
      expect(result.temporalReviews[0]).toMatchObject({ kind: 'other', audioQuoteVerified: true });
      expect(result.ranges[0]).toMatchObject({ kind: 'other', gameId: null });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test('keeps an upstream audio quote mismatch uncertain when the frames do not agree', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-sample-quote-mismatch-'));
    try {
      const config = getGameConfig({}), source = { mediaPath: 'original.flv' };
      const timeline = { key: 'quote-mismatch', samples: [{ index: 1, time: 60 }],
        ranges: [{ first: 1, last: 1, kind: 'uncertain', note: 'Need original context' }] };
      const transcribe = jest.fn(async () => ({ segments: [{ start: 2, end: 5, text: '本地转写内容' }] }));
      const visualRequest = jest.fn(async () => ({ text: JSON.stringify({ kind: 'other', heardWords: '上游幻听内容', reason: 'unsupported quote',
        frames: Array.from({ length: 5 }, (_, i) => ({ index: i + 1, activity: i < 3 ? 'other' : 'black', description: 'talking avatar fading to black' })) }) }));
      const result = await visual.resolveUncertainSamples(timeline, { source, duration: 120, streamerName: 'Host' },
        { config: {}, mediaPath: source.mediaPath, transcribe, visualRequest,
          extract: async (args: string[]) => fs.writeFileSync(args.at(-1), Buffer.alloc(1280)) }, config,
        { directory }, mediaSettings({}, config, 'visual'), path.join(directory, 'TIMELINE.json'));
      expect(result.ranges[0].kind).toBe('uncertain');
      expect(result.temporalReviews[0]).toMatchObject({ validationIssue: 'audio_quote_mismatch' });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test('resolves an unverifiable quote from five agreeing frames instead of wedging the recording', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-sample-quote-frames-'));
    try {
      const config = getGameConfig({}), source = { mediaPath: 'original.flv' };
      const timeline = { key: 'quote-frames', samples: [{ index: 1, time: 60 }],
        ranges: [{ first: 1, last: 1, kind: 'uncertain', note: 'Need original context' }] };
      const transcribe = jest.fn(async () => ({ segments: [{ start: 2, end: 5, text: '本地转写内容' }] }));
      const visualRequest = jest.fn(async () => ({ text: JSON.stringify({ kind: 'other', heardWords: '魂大人别走', reason: 'on-screen subtitle',
        frames: Array.from({ length: 5 }, (_, i) => ({ index: i + 1, activity: 'other', description: 'talking avatar with chat' })) }) }));
      const result = await visual.resolveUncertainSamples(timeline, { source, duration: 120, streamerName: 'Host' },
        { config: {}, mediaPath: source.mediaPath, transcribe, visualRequest,
          extract: async (args: string[]) => fs.writeFileSync(args.at(-1), Buffer.alloc(1280)) }, config,
        { directory }, mediaSettings({}, config, 'visual'), path.join(directory, 'TIMELINE.json'));
      expect(result.ranges[0].kind).toBe('other');
      expect(result.temporalReviews[0]).toMatchObject({ audioQuoteVerified: false, kind: 'other' });
      expect(result.temporalReviews[0].validationIssue).toBeUndefined();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('requires complete visual coverage and an allowed game', () => {
    const games = [{ id: 'elden-ring' }];
    const ranges = [{ first: 1, last: 2, kind: 'other', note: 'avatar' },
      { first: 3, last: 4, kind: 'gameplay', gameId: 'elden-ring', note: 'live game HUD' }];
    expect(visual.parseTimeline({ text: JSON.stringify({ ranges }) }, 4, games).ranges).toHaveLength(2);
    expect(() => visual.parseTimeline({ text: JSON.stringify({ ranges }) }, 5, games)).toThrow(/every sample/);
    expect(() => visual.parseTimeline({ text: JSON.stringify({ ranges: [{ ...ranges[1], first: 1, gameId: 'another-game' }] }) }, 4, games)).toThrow();
  });
  test('uses local evidence to reduce the upstream image set and resumes in batches', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-timeline-batches-'));
    try {
      const root = { streamGameClips: { visual: { sampleSeconds: 120, aiSampleSeconds: 300,
        aiOtherSampleSeconds: 600, aiBoundaryPaddingSeconds: 60, maxFramesPerBatch: 3 } } };
      const config = getGameConfig(root);
      const jpeg = await sharp({ create: { width: 480, height: 270, channels: 3, background: '#101010' } }).jpeg().toBuffer();
      const visualRequest = jest.fn(async (prompt: string, inputs: any[]) => {
        expect(inputs).toHaveLength(1);
        const page = await sharp(inputs[0].path).metadata();
        expect(page.width).toBe(1920);
        const count = Number(prompt.match(/contains (\d+) selected samples/u)?.[1]);
        return { text: JSON.stringify({ ranges: [{ first: 1, last: count, kind: 'gameplay', gameId: 'elden-ring', note: 'live game HUD' }] }) };
      });
      const plan = { source: { mediaPath: 'fixture.flv' }, duration: 1000, streamerName: 'Host',
        events: [{ gameId: 'elden-ring', start: 0, end: 999 }] };
      const extract = jest.fn(async (args: string[]) => fs.writeFileSync(args.at(-1), jpeg));
      const result = await visual.auditGameTimeline(plan, { config: root, mediaPath: 'fixture.flv', visualRequest, extract }, config, { directory });
      expect(visualRequest.mock.calls.length).toBeGreaterThan(1);
      expect(result.visualSampling.omittedCount).toBeGreaterThan(0);
      expect(result.visualSampling.selectedCount).toBeLessThan(result.visualSampling.totalCount);
      expect(result.ranges.reduce((sum: number, row: any) => sum + row.last - row.first + 1, 0)).toBe(result.samples.length);
      expect(result.ranges.some((row: any) => row.source === 'local_stable_interpolation')).toBe(true);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test('temporal review retains uncertainty and cannot promote an unsupported game', () => {
    const games = [{ id: 'elden-ring' }];
    expect(visual.parseSampleReview({ text: JSON.stringify({ kind: 'uncertain', reason: 'black frames and silent audio' }) }, games))
      .toMatchObject({ kind: 'uncertain', gameId: null });
    expect(() => visual.parseSampleReview({ text: JSON.stringify({ kind: 'gameplay', gameId: 'unknown', reason: 'HUD' }) }, games)).toThrow();
    const evidence = { heardWords: '我量一下给你看', frames: Array.from({ length: 5 }, (_, i) => ({ index: i + 1,
      activity: i ? 'black' : 'other', description: i ? 'black screen' : 'talking avatar with a desk' })) };
    expect(visual.parseSampleReview({ text: JSON.stringify({ ...evidence, kind: 'other', gameId: 'elden-ring', reason: 'host discussing hardware' }) }, games).gameId).toBeNull();
    expect(() => visual.parseSampleReview({ text: JSON.stringify({ ...evidence, kind: 'gameplay', gameId: 'elden-ring', reason: 'guessed HUD' }) }, games)).toThrow(/actual frame/);
  });
  test('menus remain in one full session and nearby audio launch points are retained', () => {
    const plan = { events: [{ id: 'game-1', gameId: 'elden-ring', start: 150, end: 730, startObserved: true, endObserved: true,
      chapters: [], excludedRanges: [], evidenceIds: ['T1'], windows: [1] }] };
    const samples = Array.from({ length: 10 }, (_, i) => ({ time: i * 120 }));
    const timeline = { key: 'x', samples, ranges: [{ first: 1, last: 4, kind: 'other' },
      { first: 5, last: 5, kind: 'gameplay', gameId: 'elden-ring', note: 'game HUD' },
      { first: 6, last: 7, kind: 'gameplay', gameId: 'elden-ring', note: 'inventory and gameplay' },
      { first: 8, last: 10, kind: 'other' }] };
    expect(visual.reconcileTimeline(plan, timeline)).toHaveLength(1);
    expect(visual.reconcileTimeline(plan, timeline)[0]).toMatchObject({ start: 150, end: 730 });
  });
  test('a long capture setup retains the detected launch for independent boundary review', () => {
    const plan = { events: [{ id: 'game-1', gameId: 'elden-ring', start: 100, end: 1500, startObserved: true, endObserved: true,
      chapters: [], excludedRanges: [], evidenceIds: ['T1'], windows: [1] }] };
    const samples = Array.from({ length: 15 }, (_, i) => ({ time: i * 120 }));
    const timeline = { key: 'setup', samples, ranges: [{ first: 1, last: 10, kind: 'other' },
      { first: 11, last: 13, kind: 'gameplay', gameId: 'elden-ring', note: 'live game after capture setup' },
      { first: 14, last: 15, kind: 'other' }] };
    expect(visual.reconcileTimeline(plan, timeline)[0]).toMatchObject({ start: 100, end: 1500 });
  });
  test('sparse visual classification cannot discard a text-observed game ending', () => {
    const plan = { events: [{ id: 'game-1', gameId: 'elden-ring', start: 100, end: 1500, startObserved: true, endObserved: true,
      chapters: [], excludedRanges: [], evidenceIds: ['T1'], windows: [1] }] };
    const samples = Array.from({ length: 15 }, (_, i) => ({ time: i * 120 }));
    const timeline = { key: 'ending', samples, ranges: [{ first: 1, last: 2, kind: 'other' },
      { first: 3, last: 10, kind: 'gameplay', gameId: 'elden-ring', note: 'live game' },
      { first: 11, last: 15, kind: 'other' }] };
    expect(visual.reconcileTimeline(plan, timeline)[0]).toMatchObject({ start: 100, end: 1500 });
    const uncertainMerged = { ...plan, events: [{ ...plan.events[0], end: 1680, endObserved: false }],
      rawEvents: [plan.events[0], { ...plan.events[0], start: 1440, end: 1680, startObserved: false, endObserved: false }] };
    expect(visual.reconcileTimeline(uncertainMerged, timeline)[0]).toMatchObject({ start: 100, end: 1500 });
  });
});

describe('verified session game anchor', () => {
  const games = [
    { id: 'elden-ring', name: '艾尔登法环', aliases: ['艾尔登法环', '老头环', 'ELDEN RING'] },
    { id: 'game-phantom', name: '影之刃零', aliases: ['影之刃零'] }
  ];
  const config = { games, catalogEvidence: { games: ['影之刃零'] } };

  test('a verified summary anchors the session to its own games', () => {
    expect(visual.sessionAnchorIds(config)).toEqual(['game-phantom']);
    expect(visual.sessionAnchorIds({ games })).toEqual([]);
    expect(visual.anchorClause(config, ['game-phantom'])).toContain('影之刃零');
    expect(visual.anchorClause(config, ['game-phantom'])).toContain('艾尔登法环');
  });

  test('a Souls-like HUD is not evidence for another allowed game', () => {
    // The 2026-11-01 failure: 影之刃零 boss fights were labelled 艾尔登法环 by genre alone.
    const response = { text: JSON.stringify({ ranges: [
      { first: 1, last: 3, kind: 'gameplay', gameId: 'elden-ring', note: 'third-person action RPG with a boss health bar' },
      { first: 4, last: 5, kind: 'other', note: 'talking avatar' }] }) };
    const timeline = visual.parseTimeline(response, 5, games, ['game-phantom']);
    expect(timeline.ranges[0].gameId).toBe('game-phantom');
    expect(timeline.anchorCorrections).toEqual([{ first: 1, last: 3, from: 'elden-ring',
      reason: '画面未读出该游戏自己的标题或独占界面文字，按本场已核实游戏归并。' }]);
  });

  test('quoted on-screen title text still proves a different game', () => {
    const response = { text: JSON.stringify({ ranges: [
      { first: 1, last: 2, kind: 'gameplay', gameId: 'elden-ring', note: 'title screen', textEvidence: 'ELDEN RING' },
      { first: 3, last: 4, kind: 'gameplay', gameId: '影之刃零', note: 'original frame name' }] }) };
    const timeline = visual.parseTimeline(response, 4, games, ['game-phantom']);
    expect(timeline.ranges.map(row => row.gameId)).toEqual(['elden-ring', 'game-phantom']);
    expect(timeline.anchorCorrections).toBeUndefined();
  });

  test('without a verified summary the allowlist keeps its old behaviour', () => {
    const response = { text: JSON.stringify({ ranges: [{ first: 1, last: 2, kind: 'gameplay', gameId: 'elden-ring', note: 'boss bar' }] }) };
    expect(visual.parseTimeline(response, 2, games, []).ranges[0].gameId).toBe('elden-ring');
  });

  test('an uncertain sample resolved to a lookalike is anchored too', () => {
    const row = { kind: 'gameplay', gameId: 'elden-ring', reason: 'action RPG HUD',
      heardWords: 'silence', frames: Array.from({ length: 5 }, (_, i) => ({ index: i + 1, activity: 'gameplay', description: 'action RPG' })) };
    expect(visual.parseSampleReview({ text: JSON.stringify(row) }, games, ['game-phantom']).gameId).toBe('game-phantom');
  });
});
