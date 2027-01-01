const fs = require('fs');
const os = require('os');
const path = require('path');
const generator = require('../ai_text_generator');
const { requestSelectionText, validSelectionResponse } = require('./selection_request');
const { buildSubtitleEvidence } = require('./subtitle_evidence');

describe('selection usage accounting', () => {
  test('configured editorial route pins ranking, editing and repairs while keeping recall and boundary review independent', async () => {
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: {} });
    const stage = jest.spyOn(require('./enhancement_runner'), 'requestStage').mockResolvedValue({ text: 'valid', meta: {} });
    const config = { ai: { rankThenEdit: { enabled: true, model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      stageRoomIds: ['1'], stages: { detail: { model: 'independent-reviewer' } } } };
    const options = { primaryModel: 'gpt-6-luna', maxTokens: 5000, responseFormat: { type: 'json_schema' } };
    try {
      for (const phase of ['global-rank', 'global-rank-quota-correction', 'detail-1', 'detail-1-topic-repair',
        'source-boundary-repair', 'final-boundary-repair', 'recall-1', 'detail-1-topic-repair-boundary-review']) {
        await requestSelectionText('Evidence', options, config, { ai: { text: { provider: 'daiYu' } } },
          { roomId: '1' }, phase, {}, () => true);
      }
      for (const [, sent] of generate.mock.calls.slice(0, 6)) expect(sent).toMatchObject({ primaryModel: 'gpt-6.2-sol',
        apiMode: 'responses', reasoningEffort: 'high', strictEvaluation: true, responseFormat: options.responseFormat });
      expect(generate).toHaveBeenCalledTimes(7);
      expect(generate.mock.calls[6][1]).toMatchObject({ primaryModel: 'gpt-6-luna' });
      expect(stage).toHaveBeenCalledTimes(1);
      expect(stage.mock.calls[0][0]).toMatchObject({ model: 'independent-reviewer' });
    } finally { generate.mockRestore(); stage.mockRestore(); }
  });

  test('changed default flash routes invalidate cached selections without changing the prompt', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-profile-'));
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: {} });
    const profiles = require('../workflow-runtime').loadWorkflow('text/profiles');
    const root = { ai: { text: { provider: 'daiYu', defaultProfile: 'flash', daiYu: { model: 'gpt-6-luna' },
      profiles: structuredClone(profiles.DEFAULT_TEXT_PROFILES) } } };
    const request = () => requestSelectionText('Same source.', { primaryModel: 'gpt-6-luna' }, {}, root,
      { selectionCacheDirectory: directory }, 'detail-profile-v1', {}, () => true);
    try {
      await request(); await request();
      expect(generate).toHaveBeenCalledTimes(1);
      root.ai.text.profiles.flash.routes[1].model = 'glm-5.3';
      await request();
      expect(generate).toHaveBeenCalledTimes(2);
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('configured stage routing preserves competition frame attachments', async () => {
    const enhancement = require('./enhancement_runner');
    const stage = jest.spyOn(enhancement, 'requestStage').mockResolvedValue({ text: '{"clips":[]}', meta: {} });
    const images = ['data:image/jpeg;base64,/9j/2Q=='];
    try {
      await requestSelectionText('Roster evidence.', { images }, { ai: { stageRoomIds: ['1741667419'],
        stages: { rerank: { provider: 'daiYu', model: 'fixture' } } } }, {}, { roomId: '1741667419' },
        'topic_preflight_single_v5', {}, () => true);
      expect(stage).toHaveBeenCalledTimes(1);
      expect(stage.mock.calls[0][5]).toEqual(images);
    } finally { stage.mockRestore(); }
  });

  test('changed roster image bytes invalidate selection cache while identical attachments reuse it', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-roster-'));
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: {} });
    const request = image => requestSelectionText('Same source.', { images: [image] }, {},
      { ai: { text: { provider: 'daiYu' } } }, { selectionCacheDirectory: directory }, 'topic_preflight_single_v5', {}, () => true);
    try {
      await request('data:image/jpeg;base64,/9j/2Q==');
      await request('data:image/jpeg;base64,/9j/2Q==');
      await request('data:image/jpeg;base64,/9j/AA==');
      expect(generate).toHaveBeenCalledTimes(2);
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('game detection defaults to daiYu despite a global tuZi provider and preserves failures', async () => {
    const config = require('./stream_game_plan').getGameConfig({});
    const daiYu = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: '{"events":[]}', meta: {} });
    const tuZi = jest.spyOn(generator, 'generateTextWithTuZi').mockRejectedValue(new Error('Unexpected paid provider'));
    const root = { ai: { text: { provider: 'tuZi' } } };
    const request = () => requestSelectionText('Game source.', { strictEvaluation: true }, config, root,
      {}, 'stream-games-v1', {}, () => true);
    try {
      await expect(request()).resolves.toMatchObject({ text: '{"events":[]}' });
      const failure = new Error('daiYu unavailable');
      daiYu.mockRejectedValueOnce(failure);
      await expect(request()).rejects.toBe(failure);
      expect(daiYu).toHaveBeenCalledTimes(2);
      expect(daiYu.mock.calls[0][1]).toMatchObject({ strictEvaluation: true });
      expect(tuZi).not.toHaveBeenCalled();
      await expect(requestSelectionText('Explicit alternative.', {}, { ai: { provider: 'tuZi' } }, root,
        {}, 'stream-games-v1', {}, () => true)).rejects.toThrow('Unexpected paid provider');
      expect(tuZi).toHaveBeenCalledTimes(1);
    } finally { daiYu.mockRestore(); tuZi.mockRestore(); }
  });

  test('retains failed request diagnostics and known subtotals without replacing unknown totals with zero', async () => {
    const failure = Object.assign(new Error('Request failed'), { attempts: [
      { provider: 'daiYu', model: 'same-model', status: 'failure', requestStarted: true, usageUnknown: true, requestId: 'unknown-use' },
      { provider: 'daiYu', model: 'same-model', status: 'failure', requestStarted: true, usageUnknown: false,
        requestId: 'known-use', promptTokens: 100, completionTokens: 25 }
    ] });
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockRejectedValue(failure);
    const diagnostics = {};
    try {
      await expect(requestSelectionText('Source.', {}, {}, { ai: { text: { provider: 'daiYu' } } }, {}, 'rerank', diagnostics, () => true))
        .rejects.toBe(failure);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(diagnostics.requests).toHaveLength(1);
      expect(diagnostics.requests[0]).toMatchObject({ status: 'failure', requestCount: 2, usageUnknown: true,
        promptTokens: null, completionTokens: null, knownUsage: { promptTokens: 100, completionTokens: 25 }, attempts: failure.attempts });
    } finally { generate.mockRestore(); }
  });

  test('success after a measured failed attempt counts both attempts', async () => {
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: { model: 'same-model', attempts: [
      { provider: 'daiYu', status: 'failure', requestStarted: true, promptTokens: 50, completionTokens: 5 },
      { provider: 'tuZi', status: 'success', requestStarted: true, promptTokens: 100, completionTokens: 10 }
    ] } });
    const diagnostics = {};
    try {
      await requestSelectionText('Source.', {}, {}, { ai: { text: { provider: 'daiYu' } } }, {}, 'rerank', diagnostics, () => true);
      expect(diagnostics.requests[0]).toMatchObject({ status: 'success', requestCount: 2, usageUnknown: false,
        promptTokens: 150, completionTokens: 15, provider: 'tuZi' });
    } finally { generate.mockRestore(); }
  });

  test('a joined failed request is accounted to its owner once, and the original error is not mutated', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-joined-failure-'));
    const failure = Object.assign(new Error('Rejected final text'), { attempts: [
      { provider: 'daiYu', status: 'failure', requestStarted: true, usageUnknown: false, requestId: 'one-http', promptTokens: 100, completionTokens: 25 }
    ] });
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockRejectedValue(failure);
    const diagnostics = {};
    const request = () => requestSelectionText('Source.', {}, {}, { ai: { text: { provider: 'daiYu' } } },
      { selectionCacheDirectory: directory }, 'rerank', diagnostics, () => true);
    try {
      const results = await Promise.allSettled([request(), request()]);
      expect(results.every(result => result.status === 'rejected')).toBe(true);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(failure).not.toHaveProperty('selectionCache');
      expect(diagnostics.requests.filter(row => row.joinedRequest)).toHaveLength(1);
      expect(diagnostics.requests.reduce((sum, row) => sum + row.promptTokens, 0)).toBe(100);
      expect(diagnostics.requests.reduce((sum, row) => sum + row.requestCount, 0)).toBe(1);
      const joined = diagnostics.requests.find(row => row.joinedRequest);
      expect(joined).toMatchObject({ status: 'failure', cacheHit: false, promptTokens: 0, requestCount: 0,
        reusedGeneration: { requestCount: 1, promptTokens: 100, completionTokens: 25 } });
      await expect(request()).rejects.toBe(failure);
      expect(generate).toHaveBeenCalledTimes(2);
      expect(diagnostics.requests.reduce((sum, row) => sum + row.promptTokens, 0)).toBe(200);
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('joined incomplete results are rejected without caching or counting the same usage twice', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-joined-incomplete-'));
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid looking text', meta: {
      finishReason: 'incomplete', attempts: [{ status: 'success', requestStarted: true, promptTokens: 100, completionTokens: 25 }]
    } });
    const diagnostics = {};
    const request = () => requestSelectionText('Source.', {}, {}, { ai: { text: { provider: 'daiYu' } } },
      { selectionCacheDirectory: directory }, 'rerank', diagnostics, () => true);
    try {
      const results = await Promise.allSettled([request(), request()]);
      expect(results.every(result => result.status === 'rejected')).toBe(true);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(diagnostics.requests.reduce((sum, row) => sum + row.promptTokens, 0)).toBe(100);
      expect(diagnostics.requests.reduce((sum, row) => sum + row.requestCount, 0)).toBe(1);
      expect(diagnostics.requests.every(row => row.status === 'failure')).toBe(true);
      expect(fs.readdirSync(directory).filter(name => name !== '.attempt-outcomes')).toEqual([]);
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('routing hints and transport retry limits reuse the existing semantic result cache', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-static-route-'));
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: {} });
    const prompt = 'Stable rules.\nSource facts.';
    const request = options => requestSelectionText(prompt, { primaryModel: 'same-model', ...options }, {},
      { ai: { text: { provider: 'daiYu' } } }, { selectionCacheDirectory: directory }, 'recall', {}, r => r.text === 'valid');
    try {
      await request({});
      await request({ staticPromptCachePrefix: 'Stable rules.\n' });
      await request({ staticPromptCachePrefix: 'Stable' });
      await request({ daiYuTransientMaxAttempts: 2 });
      await request({ daiYuTransientMaxAttempts: 3 });
      await request({ retry: { maxAttempts: 2, baseDelayMs: 50 } });
      expect(generate).toHaveBeenCalledTimes(1);
      await request({ staticPromptCachePrefix: 'Stable rules.\n', reasoningEffort: 'high' });
      expect(generate).toHaveBeenCalledTimes(2);
      expect(generate.mock.calls[1][1].staticPromptCachePrefix).toBe('Stable rules.\n');
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('invalidates stage output when the actual request protocol changes', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-protocol-'));
    const originalVersion = generator.TEXT_REQUEST_PROTOCOL_VERSION;
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: {} });
    const request = () => requestSelectionText('source', {}, {}, { ai: { text: { provider: 'daiYu' } } },
      { selectionCacheDirectory: directory }, 'recall', null, r => r.text === 'valid');
    try {
      await request(); await request();
      expect(generate).toHaveBeenCalledTimes(1);
      generator.TEXT_REQUEST_PROTOCOL_VERSION = (originalVersion || 1) + 1;
      await request();
      expect(generate).toHaveBeenCalledTimes(2);
    } finally {
      generator.TEXT_REQUEST_PROTOCOL_VERSION = originalVersion;
      generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each(['object', 'array'])('validates chunk audience references against both the supplied table and clip time (%s)', shape => {
    const source = buildSubtitleEvidence([{ start: 0, end: 60, text: 'A story.' }]);
    const comments = [{ time: 20, text: 'A reaction.' }, { time: 70, text: 'A later reaction.' }];
    const clip = { startCueId: 'G1', endCueId: 'G1', event: 'An incident', evidenceCueIds: ['G1'],
      evidenceDanmakuIds: ['D1'], sourceKind: 'live_speech' };
    const config = { minClipSeconds: 1, maxClipSeconds: 90 };
    const response = value => ({ text: JSON.stringify(shape === 'array' ? [value] : { clips: [value] }) });
    expect(validSelectionResponse(response(clip), source, null, config, new Set(['G1']), comments, new Set(['D1']))).toBe(true);
    expect(validSelectionResponse(response(clip), source, null, config, new Set(['G1']), comments, new Set())).toBe(false);
    expect(validSelectionResponse(response({ ...clip, evidenceDanmakuIds: ['D2'] }), source, null, config,
      new Set(['G1']), comments, new Set(['D2']))).toBe(false);
  });

  test('counts a generated request once across joined consumers and persisted cache hits', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-usage-'));
    const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'valid', meta: {
      model: 'same-model', attempts: [{ requestId: 'req-original', responseId: 'resp-original',
        promptTokens: 1000, cachedTokens: 100, completionTokens: 70, reasoningTokens: 30 }]
    } });
    const diagnostics = {};
    const request = () => requestSelectionText('source', { primaryModel: 'same-model' }, {},
      { ai: { text: { provider: 'daiYu' } } }, { selectionCacheDirectory: directory }, 'recall', diagnostics, r => r.text === 'valid');
    try {
      await Promise.all([request(), request()]);
      await request();
      expect(generate).toHaveBeenCalledTimes(1);
      expect(diagnostics.requests).toHaveLength(3);
      const fresh = diagnostics.requests.filter(r => !r.cacheHit);
      const reused = diagnostics.requests.filter(r => r.cacheHit);
      expect(fresh).toHaveLength(1);
      expect(reused).toHaveLength(2);
      expect(diagnostics.requests.reduce((sum, r) => sum + r.promptTokens, 0)).toBe(1000);
      reused.forEach(row => expect(row).toMatchObject({
        requestId: null, responseId: null, promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0,
        reusedGeneration: { requestId: 'req-original', responseId: 'resp-original', promptTokens: 1000 }
      }));
    } finally { generate.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });
});

test('a text repair can use the configured cheaper model without changing global selection or independent review', async () => {
  const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'ok', meta: {} });
  const config = { ai: { rankThenEdit: { enabled: true, model: 'gpt-6-luna', repairModel: 'gpt-6.2-sol', reasoningEffort: 'high' } } };
  try {
    for (const phase of ['detail-1', 'detail-1-topic-repair', 'detail-1-topic-repair-topic-repair',
      'source-boundary-repair', 'final-boundary-repair', 'detail-1-topic-repair-boundary-review']) {
      await requestSelectionText('text only', { primaryModel: 'base' }, config,
        { ai: { text: { provider: 'daiYu' } } }, {}, phase, {}, () => true);
    }
    expect(generate.mock.calls.map(([, opts]) => opts.primaryModel)).toEqual([
      'gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol', 'base'
    ]);
  } finally { generate.mockRestore(); }
});

test('Sui daily repair uses Luna while ranking and title drafts stay on Sol', async () => {
  const config = require('./own_config').getOwnStreamClipsConfig(require('../../../config/production.json'), '25788785');
  const generate = jest.spyOn(generator, 'generateTextWithDaiYu').mockResolvedValue({ text: 'ok', meta: {} });
  try {
    for (const phase of ['global-rank', 'detail-1', 'detail-1-topic-repair', 'source-boundary-repair', 'final-boundary-repair']) {
      await requestSelectionText('fixture', {}, config, { ai: { text: { provider: 'daiYu' } } },
        { roomId: '25788785' }, phase, {}, () => true);
    }
    expect(generate.mock.calls.map(([, opts]) => opts.primaryModel)).toEqual([
      'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6-luna', 'gpt-6-luna'
    ]);
    expect(generate.mock.calls.map(([, opts]) => opts.reasoningEffort)).toEqual(['high', 'high', 'low', 'high', 'high']);
  } finally { generate.mockRestore(); }
});
