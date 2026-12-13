import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('./clipping/python_bin', () => ({ resolvePythonBin: () => 'python' }));

const topic = require('./topic_clipper');
const manual = require('./manual_clip_queue');
const { buildSubtitleEvidence } = require('./clipping/subtitle_evidence');
const { sourceSnapshot, fileDigest, approveRenderedClip } = require('./review_rendered_clip');
const { updateRevision, renderRevision } = require('./render_own_revision');

describe('own-stream subtitle revisions', () => {
  let directory, file, metadata, render, audit;
  const config = { ownStreamClips: { minClipSeconds: 35, maxClipSeconds: 210 } };
  const options = { candidateId: 7, reviewNote: 'Words and source checked' };
  const save = () => fs.writeFileSync(file, JSON.stringify(metadata));
  const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const correct = (extra = {}) => updateRevision(file, { ...options, action: 'correct', from: 'world', to: 'friend', ...extra }, config);

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'own-revision-'));
    file = path.join(directory, 'clip.json');
    const source = { mediaPath: path.join(directory, 'source.flv'), srtPath: path.join(directory, 'source.srt') };
    fs.writeFileSync(source.mediaPath, 'original recording');
    fs.writeFileSync(source.srtPath, '1\n00:00:01,000 --> 00:10:01,000\nHello world\n');
    const output = { metadataPath: file, mediaPath: path.join(directory, 'original.mp4'),
      srtPath: path.join(directory, 'original.srt'), coverPath: path.join(directory, 'original.jpg'), burnedSubtitles: true };
    fs.writeFileSync(output.mediaPath, 'original burned clip');
    fs.writeFileSync(output.srtPath, '1\n00:00:00,000 --> 00:01:00,000\nHello world\n');
    fs.writeFileSync(output.coverPath, 'original cover');
    const evidence = buildSubtitleEvidence(topic.parseTopicSrt(source.srtPath).segments);
    metadata = { mode: 'own_stream_fun_review', source, output, reviewIndex: 4, window: { index: 4, start: 1, end: 61, duration: 60 },
      copy: { title: '"Hello world"', description: 'Hello world', coverText: 'Hello world' }, uploadReady: true,
      streamerName: 'Host', recordedAt: '2026-09-09', streamTitle: 'Stream',
      grounding: { sourceSha256: evidence.sourceSha256, sourceKind: 'live_speech' },
      attributionRequired: true, attributionReview: { status: 'needs_review', sourceSha256: evidence.sourceSha256 },
      upload: { prefix: '[Host]', source: 'Host stream', tags: ['Host'], tid: 21 } };
    metadata.ownStreamHumanReview = { status: 'approved', note: 'Existing source review', sourceKind: 'live_speech', source: sourceSnapshot(metadata) };
    save();
    audit = jest.spyOn(require('child_process'), 'spawnSync').mockReturnValue({ status: 0, stdout: 'Audit passed' });
    render = jest.spyOn(manual, 'cutTask').mockImplementation(async task => {
      expect(task.mediaPath).toBe(source.mediaPath);
      expect(task.mediaPath).not.toBe(output.mediaPath);
      expect(task.approvedSubtitleSha256).toBe(fileDigest(task.approvedSubtitlePath));
      fs.mkdirSync(task.outputDir, { recursive: true });
      const rebuilt = { metadataPath: path.join(task.outputDir, 'clip.json'), mediaPath: path.join(task.outputDir, 'clip.mp4'),
        srtPath: path.join(task.outputDir, 'clip.srt'), coverPath: path.join(task.outputDir, 'cover.jpg'), burnedSubtitles: true };
      fs.writeFileSync(rebuilt.mediaPath, 'rebuilt video');
      fs.copyFileSync(task.approvedSubtitlePath, rebuilt.srtPath);
      fs.writeFileSync(rebuilt.coverPath, 'new cover');
      return { output: rebuilt };
    });
  });
  afterEach(() => { jest.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

  test.each([false, true])('recovers partial upload identity from the bound registry during %s', async renderOnly => {
    const registryPath = path.join(directory, 'registry.json');
    const registryUpload = { source: 'Registered stream', prefix: '[Registered]', tags: ['Registered'], tid: 22,
      roomId: 'registered-room', streamerName: 'Registered host' };
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { metadataPath: file, reviewIndex: 4, ...registryUpload } } }));
    metadata.upload.tags = ['Reviewed tag']; save();
    if (renderOnly) await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    metadata = load();
    metadata.upload = { tags: ['Reviewed tag'], tid: 21, roomId: 'reviewed-room' }; save();
    if (!renderOnly) await updateRevision(file, { ...options, registryPath, action: 'prepare', sourceKind: 'live_speech' }, config);
    await renderRevision(file, { ...options, registryPath }, config);
    const expected = { ...registryUpload, tags: ['Reviewed tag'], tid: 21, roomId: 'reviewed-room' };
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ upload: expected }), config);
    expect(load().upload).toEqual(expected);
    expect(load().uploadId).toBe(7);
  });

  test('still rejects missing upload identity when the bound registry cannot supply it', async () => {
    const registryPath = path.join(directory, 'registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { metadataPath: file, reviewIndex: 4 } } }));
    metadata.upload = { tags: ['Reviewed tag'] }; save();
    await updateRevision(file, { ...options, registryPath, action: 'prepare', sourceKind: 'live_speech' }, config);
    await expect(renderRevision(file, { ...options, registryPath }, config)).rejects.toThrow('Missing upload identity');
    expect(render).not.toHaveBeenCalled();
  });

  test('rebuilds own-stream speaker SRT evidence in its original serialized form and still rejects changed ASR evidence', async () => {
    const asr = require('./asr/asr_backends'), sidecar = require('./asr/evidence_sidecar');
    metadata.source.srtPath = path.join(directory, 'source.speaker.srt');
    const content = '1\n00:00:01,000 --> 00:10:01,000\n[UNKNOWN] Hello world\n';
    fs.writeFileSync(metadata.source.srtPath, content);
    sidecar.writeAsrEvidence(metadata.source.srtPath, content, [{ start: 1, end: 601, text: '[UNKNOWN] Hello world',
      asr: { recognizedText: 'Hello world' }, speaker: { version: 1, status: 'unknown', observations: [] } }], 'fixture');
    const parsed = asr.parseSrt(metadata.source.srtPath);
    const hash = buildSubtitleEvidence(sidecar.loadAsrEvidence(metadata.source.srtPath, parsed.segments).segments).sourceSha256;
    metadata.grounding.sourceSha256 = hash; metadata.attributionReview.sourceSha256 = hash;
    metadata.ownStreamHumanReview.source = sourceSnapshot(metadata); save();
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech', feedbackAuthorized: 'yes' }, config);
    expect(load()).toMatchObject({ rebuildRequired: true, renderedSubtitles: { sourceSha256: hash } });
    const savedBefore = fs.readFileSync(file, 'utf8');
    const evidencePath = sidecar.evidencePath(metadata.source.srtPath), data = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    data.segments[0].asr.recognizedText = 'Changed recognition'; fs.writeFileSync(evidencePath, JSON.stringify(data));
    await expect(correct()).rejects.toThrow('Original source evidence changed');
    expect(fs.readFileSync(file, 'utf8')).toBe(savedBefore);
    fs.unlinkSync(evidencePath);
    await expect(correct()).rejects.toThrow('Original source evidence changed');
    fs.writeFileSync(metadata.source.srtPath, content.replace('Hello world', 'Different words'));
    await expect(correct()).rejects.toThrow('Original source evidence changed');
    expect(render).not.toHaveBeenCalled();
  });

  test('an explicit ordinary rebuild removes inserted OP cues and stale editorial mappings under the same ID', async () => {
    metadata.style = 'highlight_first';
    metadata.editorialStyle = { selected: 'highlight_first' };
    metadata.editorialTimeline = { pieces: [{ kind: 'op' }, { kind: 'body' }] };
    fs.writeFileSync(metadata.output.srtPath, '1\n00:00:00,000 --> 00:00:03,000\nBrand OP\n'); save();
    await expect(updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config))
      .rejects.toThrow('requires --ordinary');
    await updateRevision(file, { ...options, action: 'prepare', ordinary: 'yes', sourceKind: 'live_speech' }, config);
    expect(load()).toMatchObject({ uploadId: 7, style: 'ordinary', rebuildRequired: true,
      window: { start: 1, end: 61 }, renderedSubtitles: { cues: [{ start: 0, end: 60, text: 'Hello world' }] } });
    expect(load().editorialTimeline).toBeUndefined(); expect(load().editorialStyle).toBeUndefined();
    expect(fs.readFileSync(metadata.output.srtPath, 'utf8')).toContain('Brand OP');
    expect(render).not.toHaveBeenCalled();
  });

  test('only an explicit unpublished ordinary rebuild may address a selected precision baseline', async () => {
    const registryPath = path.join(directory, 'registry.json');
    const selected = path.join(directory, 'publication.json');
    fs.writeFileSync(selected, 'immutable selected precision');
    const record = { metadataPath: selected, reviewIndex: 4, status: 'review',
      precisionSelection: { originalMetadataPath: file } };
    const writeRecord = (extra = {}) => fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { ...record, ...extra } } }));
    writeRecord();
    const prepare = { ...options, registryPath, action: 'prepare', sourceKind: 'live_speech', feedbackAuthorized: 'yes' };
    await expect(updateRevision(file, prepare, config)).rejects.toThrow('Registry ID');
    for (const status of ['uploaded', 'queued', 'rendering', 'uploading']) {
      writeRecord({ status });
      await expect(updateRevision(file, { ...prepare, ordinary: 'yes' }, config)).rejects.toThrow('Registry ID');
    }
    writeRecord({ uploadState: { bvid: 'BVEXISTING' } });
    await expect(updateRevision(file, { ...prepare, ordinary: 'yes' }, config)).rejects.toThrow('Registry ID');
    writeRecord({ precisionSelection: { originalMetadataPath: path.join(directory, 'unbound.json') } });
    await expect(updateRevision(file, { ...prepare, ordinary: 'yes' }, config)).rejects.toThrow('Registry ID');
    writeRecord();
    await updateRevision(file, { ...prepare, ordinary: 'yes' }, config);
    expect(load()).toMatchObject({ uploadId: 7, rebuildRequired: true });
    expect(fs.readFileSync(selected, 'utf8')).toBe('immutable selected precision');
    expect(render).not.toHaveBeenCalled();
  });

  test('a partial keyword result with complete burned artifacts can prepare and correct a revision', async () => {
    metadata.mode = 'local_review'; metadata.publicationKind = 'keyword_topic'; metadata.status = 'partial';
    metadata.aiReview = { sourceSha256: metadata.grounding.sourceSha256 };
    delete metadata.ownStreamHumanReview; save();
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'recount', feedbackAuthorized: 'yes' }, config);
    await correct();
    expect(load()).toMatchObject({ uploadId: 7, status: 'partial', rebuildRequired: true, uploadReady: false });
    expect(load().renderedSubtitles.cues[0].text).toBe('Hello friend');
    expect(fs.readFileSync(metadata.output.mediaPath, 'utf8')).toBe('original burned clip');
    expect(render).not.toHaveBeenCalled();
  });

  test.each(['unburned', 'media-error', 'missing-media', 'empty-subtitles'])(
    'a partial keyword result still rejects incomplete artifacts: %s', async failure => {
      metadata.mode = 'local_review'; metadata.status = 'partial';
      if (failure === 'unburned') metadata.output.burnedSubtitles = false;
      if (failure === 'media-error') metadata.output.mediaError = 'render failed';
      if (failure === 'missing-media') fs.unlinkSync(metadata.output.mediaPath);
      if (failure === 'empty-subtitles') fs.writeFileSync(metadata.output.srtPath, '');
      save();
      await expect(correct()).rejects.toThrow('Unrendered keyword candidates');
      expect(load().renderedSubtitles).toBeUndefined();
    });

  test.each([false, true])('own rebuild forces actor review with optional attribution disabled, required flag=%s', async required => {
    metadata.roomId = 'own-room'; delete metadata.ownStreamHumanReview;
    if (!required) { delete metadata.attributionRequired; delete metadata.attributionReview; }
    save();
    const publication = require('./clipping/own_automatic_publication');
    const actor = jest.spyOn(publication, 'reviewArtifactCopy').mockImplementation(async (value, _issues, context) => {
      expect(context.config.attribution).toMatchObject({ enabled: true });
      expect(context.config.attribution.roomIds).toContain('own-room');
      return { ...value, attributionReview: { status: 'passed' } };
    });
    jest.spyOn(publication, 'reviewFinals').mockImplementation(async values => values);
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    await renderRevision(file, { ...options, automaticReview: 'yes' }, config);
    expect(actor).toHaveBeenCalledTimes(1);
  });

  test('retry missing actor review without reburning, replacing operator title or reviewing published media', async () => {
    metadata.roomId = 'own-room'; delete metadata.ownStreamHumanReview; save();
    const publication = require('./clipping/own_automatic_publication');
    const actor = jest.spyOn(publication, 'reviewArtifactCopy').mockImplementationOnce(async value => ({ ...value,
      publicCopyPending: true, uploadReady: false, attributionReview: { status: 'needs_review', invalidated: 'review_or_copy_changed' } }));
    jest.spyOn(publication, 'reviewFinals').mockImplementation(async values => values);
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    await renderRevision(file, { ...options, automaticReview: 'yes' }, config);
    metadata = load(); metadata.renderedSubtitles.review.acceptanceMode = 'feedback'; save();
    const registryPath = path.join(directory, 'registry.json');
    const retry = { ...options, automaticReview: 'yes', registryPath, reviewExisting: 'yes' };
    function register(status) {
      fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { status, metadataPath: file, reviewIndex: 4, mediaPath: metadata.output.mediaPath } } }));
    }
    register('uploaded');
    await expect(renderRevision(file, retry, config)).rejects.toThrow('idle pending review');
    register('needs_review');
    await expect(renderRevision(file, retry, { ...config, ai: { text: { enabled: false } } })).rejects.toThrow('Text AI disabled');
    expect(load()).toEqual(metadata);
    actor.mockImplementationOnce(async value => ({ ...value, copy: { ...value.copy, title: 'Replacement' } }));
    await expect(renderRevision(file, retry, config)).rejects.toThrow('operator title');
    expect(load()).toEqual(metadata);
    actor.mockImplementationOnce(async value => ({ ...value, attributionReview: { status: 'passed' } }));
    await renderRevision(file, retry, config);
    expect(load()).toMatchObject({ renderedSubtitles: metadata.renderedSubtitles, output: metadata.output,
      attributionReview: { status: 'passed' }, publicCopyPending: false });
    expect(render).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])('keyword rebuild uses fresh topic review and preserves required attribution=%s', async required => {
    metadata.mode = 'local_review'; metadata.publicationKind = 'keyword_topic'; metadata.status = 'success';
    metadata.roomId = 'another-room'; metadata.attributionRequired = required;
    metadata.aiReview = { sourceSha256: metadata.grounding.sourceSha256 };
    metadata.attributionReview.sourceSha256 = 'stale-actor-source';
    metadata.publicationReview = { policyVersion: 'topic-v1', status: 'needs_review', issues: ['Old named subject'] };
    delete metadata.ownStreamHumanReview; save();
    const publication = require('./clipping/own_automatic_publication');
    const actor = jest.spyOn(publication, 'reviewArtifactCopy').mockImplementation(async (value, _issues, context) => {
      expect(context.config.attribution).toMatchObject({ enabled: true });
      expect(context.config.attribution.roomIds).toContain('another-room');
      expect(_issues).toContain('Old named subject');
      return { ...value, attributionReview: { status: 'passed' } };
    });
    const ownFinal = jest.spyOn(publication, 'reviewFinals');
    const final = jest.spyOn(require('./clipping/topic_automatic_publication'), 'reviewCandidateFinal')
      .mockImplementation(async (value, root, adapters, reviewOptions) => {
        expect(root).toBe(config); expect(reviewOptions).toEqual({ finalOnly: true });
        expect(adapters.buildPreflightEvidence).toEqual(expect.any(Function));
        expect(value.output.mediaPath).not.toBe(metadata.output.mediaPath);
        expect(value.attributionRequired).toBe(required);
        return { ...value, publicationReview: { policyVersion: 'topic-v1', status: 'needs_review', issues: ['Fresh blocker'] },
          publicationDecision: { action: 'needs_human' } };
      });
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    await renderRevision(file, { ...options, automaticReview: 'yes' }, config);
    expect(final).toHaveBeenCalledTimes(1); expect(ownFinal).not.toHaveBeenCalled();
    expect(actor).toHaveBeenCalledTimes(required ? 1 : 0);
    expect(load()).toMatchObject({ uploadId: 7, attributionRequired: required,
      publicationReview: { policyVersion: 'topic-v1', status: 'needs_review', issues: ['Fresh blocker'] } });
    expect(load().ownStreamHumanReview).toBeUndefined();
    fs.appendFileSync(metadata.source.srtPath, '\n2\n00:10:01,000 --> 00:10:02,000\nChanged source\n');
    await expect(updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config))
      .rejects.toThrow('Original source evidence changed');
  });

  test('timing rebuild renders calibrated subtitles under the same ID and records independent AI authority', async () => {
    const snapshot = sourceSnapshot(metadata);
    const aligned = path.join(directory, 'aligned.srt');
    fs.writeFileSync(aligned, '1\n00:01:01,000 --> 00:02:01,000\nHello world\n');
    const descriptor = { mode: 'repaired_source_audio', originalSrtPath: snapshot.srtPath, originalSrtSha256: snapshot.srtSha256, path: aligned };
    const record = path.join(directory, 'bound-record.json');
    fs.writeFileSync(record, JSON.stringify(descriptor));
    const readTranscript = jest.spyOn(require('./clipping/stream_activity_transcript'), 'readTimingTranscript').mockReturnValue(descriptor);
    metadata.qaRequired = true; save();
    const publication = require('./clipping/own_automatic_publication');
    jest.spyOn(publication, 'reviewArtifactCopy').mockImplementation(async value => ({ ...value, attributionReview: { status: 'passed' } }));
    jest.spyOn(publication, 'reviewFinals').mockImplementation(async values => values.map(value => ({ ...value,
      publicationReview: { status: 'passed' }, publicationDecision: { action: 'auto_queue' } })));
    jest.spyOn(require('./workflow-runtime').loadWorkflow('clipping/ownTimingRecovery'), 'verifyRenderedTimingAudio')
      .mockImplementation(async value => value);
    await updateRevision(file, { ...options, action: 'prepare', transcriptRecord: record,
      start: 61, end: 121, sourceKind: 'live_speech' }, config);
    expect(load()).toMatchObject({ uploadId: 7, rebuildRequired: true, uploadReady: false, source: { srtPath: aligned } });
    expect(load().publicationReview).toBeUndefined(); expect(load().ownStreamHumanReview).toBeUndefined();
    await renderRevision(file, { ...options, automaticReview: 'yes' }, config);
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ start: 61, end: 121, srtPath: aligned }), config);
    const revised = load();
    expect(revised.ownStreamHumanReview).toBeUndefined(); expect(revised.publicationReview.status).toBe('passed');
    expect(revised.renderedTimingRepair.rendered.video).toBe(fileDigest(revised.output.mediaPath));
    expect(fs.readFileSync(revised.renderedTimingRepair.originalOutput.mediaPath, 'utf8')).toBe('original burned clip');
    await updateRevision(file, { ...options, action: 'prepare', transcriptRecord: record,
      start: 62, end: 120, sourceKind: 'live_speech' }, config);
    expect(readTranscript).toHaveBeenLastCalledWith(record, snapshot, config, true);
    expect(load()).toMatchObject({ qaRequired: true, attributionRequired: true, rebuildRequired: true,
      renderedTimingRepair: { originalSource: snapshot }, source: { srtPath: aligned } });
  });

  test.each(['passed', 'needs_review'])('runs the bounded final repair path after an own-stream rebuild and preserves its verdict: %s', async status => {
    delete metadata.ownStreamHumanReview; save();
    const publication = require('./clipping/own_automatic_publication');
    jest.spyOn(publication, 'reviewArtifactCopy').mockImplementation(async value => ({ ...value, attributionReview: { status: 'passed' } }));
    const final = jest.spyOn(publication, 'reviewFinals').mockImplementation(async values => values.map(value => {
      expect(value.renderedSubtitles.review.note).toBe(options.reviewNote);
      expect(value.output.mediaPath).not.toBe(metadata.output.mediaPath);
      return { ...value, publicationReview: { status, issues: status === 'needs_review' ? ['Unresolved audio'] : [] } };
    }));
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    await renderRevision(file, { ...options, automaticReview: 'yes' }, config);
    expect(final).toHaveBeenCalledTimes(1);
    expect(load()).toMatchObject({ uploadId: 7, publicationReview: { status } });
    expect(load().ownStreamHumanReview).toBeUndefined();
  });

  test('an explicit rebuilt window does not reuse diagnostics from the previous window', async () => {
    metadata.automaticSubtitleRepairAttempt = { status: 'inconclusive', evidencePath: 'old-window/audio.json' };
    metadata.automaticSubtitleRepairError = 'old diagnostic failure';
    save();
    const before = fs.readFileSync(file, 'utf8');
    await updateRevision(file, { ...options, action: 'prepare', start: 2, end: 70, sourceKind: 'live_speech' }, config);
    expect(load().automaticSubtitleRepairAttempt).toBeUndefined();
    expect(load().automaticSubtitleRepairError).toBeUndefined();
    expect(load().rebuildRequired).toBe(true);
    const history = path.join(directory, 'subtitle_revisions', '7', 'history');
    expect(fs.readdirSync(history).map(name => fs.readFileSync(path.join(history, name), 'utf8'))).toContain(before);
  });

  function denyLockCleanup() {
    const unlink = fs.unlinkSync;
    jest.spyOn(require('fs'), 'unlinkSync').mockImplementation((name: any) => {
      if (String(name).endsWith('.cut.lock')) throw new Error('cleanup denied');
      return unlink(name);
    });
    return jest.spyOn(console, 'warn').mockImplementation(() => {});
  }

  test('lock cleanup failure preserves a saved revision', async () => {
    const warning = denyLockCleanup();
    await expect(correct({ cue: 1 })).resolves.toMatchObject({ pendingRebuild: true, candidateRevision: 1 });
    expect(warning).toHaveBeenCalledWith('Candidate lock cleanup failed:', expect.any(String), 'cleanup denied');
  });

  test('lock cleanup failure preserves the original validation error', async () => {
    metadata.uploadId = 7;
    save();
    denyLockCleanup();
    await expect(updateRevision(file, { ...options, candidateId: 8, action: 'draft' }, config)).rejects.toThrow('ID');
  });

  test('literal corrections preserve old artifacts, cue times, ID and revision history', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const result = await correct({ cue: 1 });
    expect(result).toMatchObject({ pendingRebuild: true, candidateRevision: 1 });
    expect(load()).toMatchObject({ uploadId: 7, reviewIndex: 4, uploadReady: false, rebuildRequired: true });
    expect(load().renderedSubtitles.cues[0]).toMatchObject({ start: 0, end: 60, text: 'Hello friend' });
    expect(fs.readFileSync(metadata.output.srtPath, 'utf8')).toContain('Hello world');
    expect(fs.readFileSync(metadata.output.mediaPath, 'utf8')).toBe('original burned clip');
    expect(load().copy.title).toBe('"Hello friend"');
    expect(load().renderedSubtitles.edits[0].authority).toBe('user');
    const history = path.join(directory, 'subtitle_revisions', '7', 'history');
    expect(fs.readdirSync(history).map(name => fs.readFileSync(path.join(history, name), 'utf8'))).toContain(before);
    render.mockClear();
    const retry = await correct({ cue: 1 });
    expect(retry.candidateRevision).toBe(1);
    expect(render).not.toHaveBeenCalled();
  });

  test('a new short event requires a bound explicit duration review and still rejects out-of-source windows', async () => {
    const prepare = { ...options, action: 'prepare', start: 1, end: 7, sourceKind: 'live_speech' };
    await expect(updateRevision(file, prepare, config)).rejects.toThrow('Short clips require');
    await expect(updateRevision(file, { ...prepare, allowShort: 'yes' }, config)).rejects.toThrow('duration-note');
    await updateRevision(file, { ...prepare, allowShort: 'yes', durationNote: 'Complete two-sentence exchange' }, config);
    expect(load().durationApproval).toMatchObject({ kind: 'short', start: 1, end: 7, authority: 'user' });
    const saved = load(); saved.window.end = 8; fs.writeFileSync(file, JSON.stringify(saved));
    await expect(renderRevision(file, options, config)).rejects.toThrow('no longer matches');
  });

  test('a held-before-render candidate can be explicitly reviewed and rendered under its original ID', async () => {
    metadata.preRenderHold = true; metadata.status = 'held_before_render';
    metadata.publicCopyPending = true; metadata.uploadReady = false;
    metadata.output.mediaPath = null; metadata.output.coverPath = null; metadata.output.burnedSubtitles = false;
    delete metadata.ownStreamHumanReview; save();
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    await renderRevision(file, options, config);
    expect(load().uploadId).toBe(7);
    expect(load().preRenderHold).toBeUndefined();
    expect(load().output.burnedSubtitles).toBe(true);
    expect(load().ownStreamHumanReview.status).toBe('approved');
    expect(render).toHaveBeenCalledTimes(1);
  });

  test('a held candidate cannot adopt a replaced source recording at first rebuild', async () => {
    metadata.preRenderHold = true; metadata.preRenderSource = sourceSnapshot(metadata);
    metadata.output.mediaPath = null; metadata.uploadReady = false;
    delete metadata.ownStreamHumanReview; save();
    fs.writeFileSync(metadata.source.mediaPath, 'replaced source recording');
    await expect(updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config))
      .rejects.toThrow('Original recording or sidecars changed');
    expect(render).not.toHaveBeenCalled();
  });

  test.each([{ from: 'absent' }, { cue: 2 }, { to: '' }, { to: '\ninvalid' }])('rejects invalid corrections without committing %o', async extra => {
    const before = fs.readFileSync(file, 'utf8');
    await expect(correct(extra)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('subtitles reads the current revision without writing metadata', async () => {
    await correct();
    const before = fs.readFileSync(file, 'utf8');
    expect((await updateRevision(file, { ...options, action: 'draft' }, config)).cues[0].text).toBe('Hello friend');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('source, SRT and ID drift are rejected', async () => {
    await correct();
    await expect(updateRevision(file, { ...options, candidateId: 8, action: 'draft' }, config)).rejects.toThrow('ID');
    fs.appendFileSync(load().renderedSubtitles.path, 'tampered');
    await expect(updateRevision(file, { ...options, action: 'approve' }, config)).rejects.toThrow('outside the correction');
    fs.appendFileSync(metadata.source.srtPath, 'source drift');
    await expect(correct()).rejects.toThrow('source evidence changed');
  });

  test('does not adopt an out-of-band edit to an already reviewed SRT as the baseline', async () => {
    metadata.ownStreamHumanReview.digests = { subtitles: fileDigest(metadata.output.srtPath) };
    save();
    fs.appendFileSync(metadata.output.srtPath, '\n2\n00:00:59,000 --> 00:01:00,000\nUnapproved words\n');
    const before = fs.readFileSync(file, 'utf8');
    await expect(correct()).rejects.toThrow('changed since review');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('a new window is rebuilt from source subtitles before any corrections', async () => {
    metadata.ownStreamHumanReview.digests = { subtitles: fileDigest(metadata.output.srtPath) };
    save();
    await updateRevision(file, { ...options, action: 'prepare', start: 2, end: 70, sourceKind: 'live_speech' }, config);
    expect(load().window).toMatchObject({ start: 2, end: 70, duration: 68 });
    expect(load().renderedSubtitles.cues.at(-1).end).toBe(68);
    expect(fs.readFileSync(path.join(directory, 'original.srt'), 'utf8')).toContain('00:01:00,000');
  });

  test('cannot approve the old burned video after changing only subtitles', async () => {
    await correct();
    await expect(approveRenderedClip(file, { id: 7, reviewNote: 'Checked' }, config)).rejects.toThrow('must be rendered');
  });

  test('renders the exact approved revision from source and retries reuse successful media', async () => {
    const draft = await correct();
    await expect(renderRevision(file, { ...options, requireApproval: true, expectedSha256: draft.candidateSrtSha256 }, config)).rejects.toThrow('queued approval');
    expect(render).not.toHaveBeenCalled();
    await updateRevision(file, { ...options, action: 'approve' }, config);
    const result = await renderRevision(file, { ...options, requireApproval: true, expectedSha256: draft.candidateSrtSha256 }, config);
    expect(result.pendingRebuild).toBe(false);
    const saved = load();
    expect(saved.mode).toBe('own_stream_fun_review');
    expect(saved.output.metadataPath).toBe(file);
    expect(saved.output.mediaPath).not.toBe(metadata.output.mediaPath);
    expect(saved.ownStreamHumanReview.digests.subtitles).toBe(draft.candidateSrtSha256);
    expect(saved.ownStreamHumanReview.clipId).toBe(7);
    expect(saved.attributionReview.status).toBe('needs_review');
    expect(saved.grounding.subtitles[0].id).toBe('R1');
    expect(audit).toHaveBeenCalledWith('python', expect.arrayContaining(['--strict-warnings']), expect.anything());
    await renderRevision(file, { ...options, requireApproval: true, expectedSha256: draft.candidateSrtSha256 }, config);
    expect(render).toHaveBeenCalledTimes(1);
  });

  test('queued copy changes or a wrong subtitle hash cannot render', async () => {
    await correct();
    await updateRevision(file, { ...options, action: 'approve' }, config);
    await expect(renderRevision(file, { ...options, requireApproval: true, expectedSha256: 'wrong' }, config)).rejects.toThrow('queued approval');
    metadata = load(); metadata.copy.title = 'Changed after enqueue'; save();
    await expect(renderRevision(file, { ...options, requireApproval: true }, config)).rejects.toThrow('queued approval');
    expect(render).not.toHaveBeenCalled();
  });

  test('failed burning leaves the old artifact and current draft intact', async () => {
    await correct();
    const before = fs.readFileSync(file, 'utf8');
    render.mockRejectedValue(new Error('GPU and CPU fallback failed'));
    await expect(renderRevision(file, options, config)).rejects.toThrow('fallback failed');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('a failed media audit cannot publish a ready canonical record', async () => {
    await correct();
    const before = fs.readFileSync(file, 'utf8');
    audit.mockReturnValue({ status: 2, stdout: 'Video duration mismatch' });
    await expect(renderRevision(file, options, config)).rejects.toThrow('audit failed');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(load().rebuildRequired).toBe(true);
  });

  test('refuses a render whose SRT differs from the saved revision', async () => {
    await correct();
    const before = fs.readFileSync(file, 'utf8');
    render.mockImplementation(async () => ({ output: { ...metadata.output, burnedSubtitles: true } }));
    await expect(renderRevision(file, options, config)).rejects.toThrow('approved subtitle revision');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('preserves concurrent metadata changes instead of committing stale render results', async () => {
    await correct();
    const run = render.getMockImplementation();
    render.mockImplementation(async task => {
      const value = await run(task);
      const newer = load(); newer.userChange = true; fs.writeFileSync(file, JSON.stringify(newer));
      return value;
    });
    await expect(renderRevision(file, options, config)).rejects.toThrow('concurrently');
    expect(load().userChange).toBe(true);
    expect(load().rebuildRequired).toBe(true);
  });

  test('restores a long rejected clip only with explicit bound duration and copy review', async () => {
    metadata.window = { index: 4, start: 1, end: 601, duration: 600 };
    metadata.selectionRejection = { reason: 'duration_out_of_bounds', minClipSeconds: 35, maxClipSeconds: 210 };
    metadata.publicCopyPending = true; metadata.output.mediaPath = null;
    delete metadata.ownStreamHumanReview;
    save();
    const prepare = { ...options, action: 'prepare', sourceKind: 'live_speech' };
    await expect(updateRevision(file, prepare, config)).rejects.toThrow('--allow-long');
    await expect(updateRevision(file, { ...prepare, allowLong: true }, config)).rejects.toThrow('--duration-note');
    await expect(updateRevision(file, { ...prepare, allowLong: true, durationNote: 'Complete conversation', title: '"Invented quote"' }, config)).rejects.toThrow('source support');
    await updateRevision(file, { ...prepare, allowLong: true, durationNote: 'Complete conversation' }, config);
    expect(load()).toMatchObject({ uploadId: 7, rebuildRequired: true, publicCopyPending: false,
      durationApproval: { start: 1, end: 601, automaticMaxSeconds: 210, note: 'Complete conversation' } });
    expect(load().selectionRejection).toBeUndefined();
    expect(load().originalSelectionRejection.reason).toBe('duration_out_of_bounds');
    expect(render).not.toHaveBeenCalled();
  });

  test('an existing short burned clip can keep its window when correcting words', async () => {
    metadata.window = { index: 4, start: 1, end: 22, duration: 21 };
    fs.writeFileSync(metadata.output.srtPath, '1\n00:00:00,000 --> 00:00:21,000\nHello world\n');
    save();
    await correct();
    await updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config);
    expect(load().window.duration).toBe(21);
    expect(load().renderedSubtitles.cues[0].text).toBe('Hello friend');
    await expect(updateRevision(file, { ...options, action: 'prepare', start: 2, end: 20,
      sourceKind: 'live_speech' }, config)).rejects.toThrow('Short clips require');
  });

  test('a selected candidate without detailed boundaries requires an explicit source-bound replan under its reserved ID', async () => {
    metadata.selectionRejection = { reason: 'missing_selected_candidate_detail' };
    metadata.window = { index: 4, start: null, end: null, duration: null };
    metadata.output = { metadataPath: file, mediaPath: null, srtPath: null, coverPath: null, burnedSubtitles: false };
    delete metadata.ownStreamHumanReview; save();
    const registryPath = path.join(directory, 'registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { metadataPath: file, reviewIndex: 4 } } }));
    const replan = { ...options, registryPath, action: 'prepare', replan: true, start: 2, end: 60,
      sourceKind: 'live_speech', title: 'Hello world', description: 'Hello world', coverText: 'Hello world' };
    const before = fs.readFileSync(file, 'utf8');
    await expect(updateRevision(file, { ...replan, replan: false }, config)).rejects.toThrow('Invalid existing source window');
    await expect(updateRevision(file, { ...replan, end: 602 }, config)).rejects.toThrow('out-of-source');
    const sourceText = fs.readFileSync(metadata.source.srtPath, 'utf8');
    fs.writeFileSync(metadata.source.srtPath, sourceText.replace('Hello world', 'Changed words'));
    await expect(updateRevision(file, replan, config)).rejects.toThrow('Original source evidence changed');
    fs.writeFileSync(metadata.source.srtPath, sourceText);
    fs.writeFileSync(file, before);
    await updateRevision(file, replan, config);
    expect(load()).toMatchObject({ uploadId: 7, reviewIndex: 4, rebuildRequired: true,
      originalSelectionRejection: { reason: 'missing_selected_candidate_detail' },
      editorialReplan: { originalWindow: { start: null, end: null }, start: 2, end: 60 },
      window: { start: 2, end: 60 } });
    expect(load().renderedSubtitles.cues).toHaveLength(1);
    expect(load().ownStreamHumanReview).toBeUndefined();
    expect(render).not.toHaveBeenCalled();
  });

  test('feedback restores a rejected placeholder only with explicit source-bound boundaries', async () => {
    metadata.selectionRejection = { reason: 'topic_repair_lost_known_continuation' };
    metadata.window = { index: 4, start: null, end: null };
    metadata.output = { metadataPath: file, mediaPath: null, burnedSubtitles: false };
    delete metadata.ownStreamHumanReview; save();
    const replan = { ...options, action: 'prepare', replan: true, start: 1, end: 61,
      sourceKind: 'recount', ...metadata.copy, feedbackAuthorized: 'yes' };
    await expect(updateRevision(file, { ...replan, feedbackAuthorized: undefined }, config)).rejects.toThrow('Invalid existing');
    await updateRevision(file, replan, config);
    expect(load().window).toMatchObject({ start: 1, end: 61 });
    expect(load().editorialReplan.acceptanceMode).toBe('feedback');
    expect(load().renderedSubtitles.cues[0].text).toBe('Hello world');
  });

  test.each([{ end: 60, groups: 0 }, { end: 100, groups: 1 }])('a changed window recomputes subtitle risks from retained source cues: %j', async ({ end, groups }) => {
    fs.writeFileSync(metadata.source.srtPath,
      '1\n00:00:01,000 --> 00:01:01,000\nHello world\n\n2\n00:01:10,000 --> 00:02:10,000\nThestarsouttotheface\n');
    metadata.window = { index: 4, start: 1, end: 130, duration: 129 };
    metadata.grounding.sourceSha256 = buildSubtitleEvidence(topic.parseTopicSrt(metadata.source.srtPath).segments).sourceSha256;
    delete metadata.attributionReview; delete metadata.ownStreamHumanReview;
    metadata.subtitleProofreading = { reviewGroups: [{ type: 'possible_foreign_audio', occurrences: [{ start: 70, end: 130 }] }] };
    save();
    await updateRevision(file, { ...options, action: 'prepare', start: 2, end, sourceKind: 'live_speech' }, config);
    expect(load().subtitleProofreading.reviewGroups).toHaveLength(groups);
    if (groups) expect(load().subtitleProofreading.reviewGroups[0].occurrences)
      .toEqual(expect.arrayContaining([expect.objectContaining({ text: 'Thestarsouttotheface' })]));
    expect(load().rebuildRequired).toBe(true);
    expect(load().ownStreamHumanReview).toBeUndefined();
  });

  test('a changed window preserves an existing in-window ambiguous-word warning even without an ASR sidecar', async () => {
    metadata.subtitleProofreading = { reviewGroups: [{ type: 'ambiguous_term', original: 'world', suggestion: 'word',
      occurrences: [{ start: 10, end: 11, cue: 1, text: 'Hello world' }] }] };
    save();
    await updateRevision(file, { ...options, action: 'prepare', start: 2, end: 60, sourceKind: 'live_speech' }, config);
    expect(load().subtitleProofreading.reviewGroups).toMatchObject([{ type: 'ambiguous_term', original: 'world',
      suggestion: 'word', occurrences: [{ start: 10, end: 11 }], windows: [{ start: 8, end: 13 }] }]);
  });

  test.each(['outside_candidate_context', 'public_copy_evidence_dropped', 'topic_needs_more_context', 'topic_boundary_incomplete', 'missing_selected_candidate_detail', 'detail_generation_failed', 'invalid_topic_ranges: expected start G4, got G5-G7', 'missing_topic_closure'])('replanning %s preserves its ID and history, then uses the normal render gates', async reason => {
    metadata.selectionRejection = { reason };
    metadata.output.mediaPath = null; metadata.output.burnedSubtitles = false;
    delete metadata.ownStreamHumanReview; save();
    const registryPath = path.join(directory, 'registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { metadataPath: file, reviewIndex: 4 } } }));
    const replan = { ...options, registryPath, action: 'prepare', replan: true, start: 2, end: 60,
      sourceKind: 'live_speech', title: 'Hello world', description: 'Hello world', coverText: 'Hello world' };
    const before = fs.readFileSync(file, 'utf8');
    await expect(updateRevision(file, { ...replan, start: 1, end: 61 }, config)).rejects.toThrow('new window');
    await expect(updateRevision(file, { ...replan, title: '"Invented quote"' }, config)).rejects.toThrow('source support');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    const draft = await updateRevision(file, replan, config);
    expect(load()).toMatchObject({ uploadId: 7, reviewIndex: 4, rebuildRequired: true,
      originalSelectionRejection: { reason },
      editorialReplan: { clipId: 7, start: 2, end: 60, originalWindow: { start: 1, end: 61 } } });
    expect(load().selectionRejection).toBeUndefined();
    await updateRevision(file, { ...options, registryPath, action: 'approve' }, config);
    await renderRevision(file, { ...options, registryPath, requireApproval: true,
      expectedSha256: draft.candidateSrtSha256 }, config);
    expect(load().output.burnedSubtitles).toBe(true);
    expect(load().uploadId).toBe(7);
    expect(load().originalSelectionRejection.reason).toBe(reason);
  });

  test.each(['overlap_after_alignment', 'topic_needs_more_context', 'detail_generation_failed'])('replanning %s refuses overlap with retained clips, including new overlap before queue approval', async reason => {
    metadata.selectionRejection = { reason }; save();
    const peerFile = path.join(directory, 'peer.json');
    const registryPath = path.join(directory, 'registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({ clips: {
      7: { metadataPath: file, reviewIndex: 4 },
      8: { metadataPath: peerFile, sourceMediaPath: metadata.source.mediaPath, status: 'uploaded' }
    } }));
    const peer = { source: metadata.source, window: { start: 50, end: 90 } };
    fs.writeFileSync(peerFile, JSON.stringify(peer));
    const replan = { ...options, registryPath, action: 'prepare', replan: true, start: 2, end: 60,
      sourceKind: 'live_speech', title: 'Hello world', description: 'Hello world', coverText: 'Hello world' };
    await expect(updateRevision(file, replan, config)).rejects.toThrow('overlaps retained clip 8');
    peer.window.start = 60;
    fs.writeFileSync(peerFile, JSON.stringify(peer));
    await updateRevision(file, replan, config);
    peer.window.start = 50;
    fs.writeFileSync(peerFile, JSON.stringify(peer));
    await expect(updateRevision(file, { ...options, registryPath, action: 'approve' }, config))
      .rejects.toThrow('overlaps retained clip 8');
    expect(render).not.toHaveBeenCalled();
  });

  test('replanning cannot recover other rejection types or silently reuse an old plan for a new window', async () => {
    metadata.selectionRejection = { reason: 'invalid_evidence' }; save();
    await expect(updateRevision(file, { ...options, action: 'prepare', replan: true,
      start: 2, end: 60, sourceKind: 'live_speech', title: 'Hello world',
      description: 'Hello world', coverText: 'Hello world' }, config)).rejects.toThrow('cannot be recovered');
    delete metadata.selectionRejection;
    metadata.originalSelectionRejection = { reason: 'outside_candidate_context' };
    metadata.editorialReplan = { clipId: 7, start: 2, end: 60, note: 'Earlier plan',
      sourceSha256: metadata.grounding.sourceSha256 };
    save();
    await expect(updateRevision(file, { ...options, action: 'approve' }, config)).rejects.toThrow('matching new editorial plan');
  });

  test('explicit feedback retains a rejected overlapping window and records acceptance without claiming playback review', async () => {
    metadata.selectionRejection = { reason: 'overlap_after_alignment' }; save();
    const registryPath = path.join(directory, 'registry.json'), peerFile = path.join(directory, 'peer.json');
    fs.writeFileSync(peerFile, JSON.stringify({ source: metadata.source, window: { start: 50, end: 90 } }));
    fs.writeFileSync(registryPath, JSON.stringify({ clips: {
      7: { metadataPath: file, reviewIndex: 4 },
      8: { metadataPath: peerFile, sourceMediaPath: metadata.source.mediaPath, status: 'uploaded' }
    } }));
    await updateRevision(file, { ...options, registryPath, action: 'prepare', replan: true,
      start: 1, end: 61, sourceKind: 'live_speech', ...metadata.copy, feedbackAuthorized: 'yes' }, config);
    expect(load().editorialReplan).toMatchObject({ acceptanceMode: 'feedback', start: 1, end: 61 });
    await renderRevision(file, { ...options, registryPath, feedbackAuthorized: 'yes' }, config);
    expect(load().ownStreamHumanReview).toMatchObject({ acceptanceMode: 'feedback', audioVisualReviewed: false });
    expect(load().output.burnedSubtitles).toBe(true);
  });

  test('cancelled unpublished drafts release their window, while a cancelled record with a publication receipt still blocks overlap', async () => {
    metadata.selectionRejection = { reason: 'missing_selected_candidate_detail' }; save();
    const registryPath = path.join(directory, 'registry.json'), peerFile = path.join(directory, 'cancelled.json');
    fs.writeFileSync(peerFile, JSON.stringify({ source: metadata.source, window: { start: 1, end: 61 } }));
    const registry = { clips: {
      7: { metadataPath: file, reviewIndex: 4 },
      8: { metadataPath: peerFile, sourceMediaPath: metadata.source.mediaPath, status: 'cancelled' }
    } };
    fs.writeFileSync(registryPath, JSON.stringify(registry));
    const replan = { ...options, registryPath, action: 'prepare', replan: true, start: 2, end: 60,
      sourceKind: 'live_speech', title: 'Hello world', description: 'Hello world', coverText: 'Hello world' };
    await updateRevision(file, replan, config);
    expect(load().editorialReplan.checkedPeers).toEqual([]);
    (registry.clips[8] as any).uploadState = { bvid: 'BVpublished' };
    fs.writeFileSync(registryPath, JSON.stringify(registry));
    await expect(updateRevision(file, { ...options, registryPath, action: 'approve' }, config))
      .rejects.toThrow('overlaps retained clip 8');
  });

  test.each(['stream_game_submission', 'stream_activity_submission', 'danmaku_replay'])('a %s archive does not block a separately edited highlight, but an overlapping highlight does', async type => {
    metadata.selectionRejection = { reason: 'public_copy_evidence_dropped' }; save();
    const peerFile = path.join(directory, 'game.json');
    const registryPath = path.join(directory, 'registry.json');
    const peer = { type, source: metadata.source, window: { start: 0, end: 90 } };
    fs.writeFileSync(peerFile, JSON.stringify(peer));
    fs.writeFileSync(registryPath, JSON.stringify({ clips: {
      7: { metadataPath: file, reviewIndex: 4 },
      8: { metadataPath: peerFile, sourceMediaPath: metadata.source.mediaPath, status: 'uploaded' }
    } }));
    const replan = { ...options, registryPath, action: 'prepare', replan: true, start: 2, end: 60,
      sourceKind: 'live_speech', title: 'Hello world', description: 'Hello world', coverText: 'Hello world' };
    await updateRevision(file, replan, config);
    expect(load().editorialReplan.checkedPeers).toEqual([]);
    await updateRevision(file, { ...options, registryPath, action: 'approve' }, config);
    fs.writeFileSync(peerFile, JSON.stringify({ ...peer, type: 'highlight', mode: 'own_stream_fun_review' }));
    await expect(updateRevision(file, { ...options, registryPath, action: 'approve' }, config))
      .rejects.toThrow('overlaps retained clip 8');
    expect(render).not.toHaveBeenCalled();
  });

  test('cannot use duration approval to bypass unrelated rejection or change corrected windows', async () => {
    metadata.selectionRejection = { reason: 'overlap' }; save();
    await expect(updateRevision(file, { ...options, action: 'prepare', allowLong: true, durationNote: 'Long', sourceKind: 'live_speech' }, config)).rejects.toThrow('new editorial plan');
    delete metadata.selectionRejection; save();
    await correct();
    await expect(updateRevision(file, { ...options, action: 'prepare', start: 2, end: 62, sourceKind: 'live_speech' }, config)).rejects.toThrow('before correcting');
  });

  test.each(['local_review', 'topic_candidate_manual_cut', 'manual_clip_queue'])('rebuilds rendered %s topics while preserving the original review, ID and source', async mode => {
    metadata.mode = mode; metadata.status = 'success'; metadata.uploadId = 7;
    delete metadata.reviewIndex; delete metadata.ownStreamHumanReview; delete metadata.attributionReview;
    metadata.window.index = 'E1-1';
    metadata.aiReview = { status: 'ready', sourceSha256: metadata.grounding.sourceSha256,
      window: { start: 1, end: 61 }, keyword: { status: 'confirmed' } };
    metadata.editorial = { copyWindow: { start: 1, end: 61 }, copyGrounding: { sourceSha256: metadata.grounding.sourceSha256,
      audience: [{ id: 'D12', time: 30, text: 'Hello world' }] } };
    delete metadata.grounding;
    const registryPath = path.join(directory, 'registry.json');
    const registry = { clips: { 7: { metadataPath: file, reviewIndex: 4, status: 'uploaded', uploadState: { bvid: 'BV_existing' } } } };
    fs.writeFileSync(registryPath, JSON.stringify(registry)); save();
    const initial = fs.readFileSync(file, 'utf8');
    const initialSource = fs.readFileSync(metadata.source.srtPath, 'utf8');
    const prepare = { ...options, registryPath, action: 'prepare', start: 0, end: 260,
      title: '弹幕 Hello world', description: 'Complete conversation', coverText: 'Hello', sourceKind: 'live_speech' };
    // Topic duration uses its own configured maximum, not the 210-second own-stream bound.
    await updateRevision(file, prepare, config);
    expect(load()).toMatchObject({ mode, uploadId: 7, reviewIndex: 4, rebuildRequired: true, uploadReady: false,
      window: { start: 0, end: 260 }, aiReview: metadata.aiReview, editorial: metadata.editorial,
      copy: { title: '弹幕 Hello world', description: 'Complete conversation' } });
    await expect(approveRenderedClip(file, { id: 7, reviewNote: 'Checked' }, config)).rejects.toThrow('must be rendered');
    await renderRevision(file, { ...options, registryPath }, config);
    const saved = load();
    expect(saved).toMatchObject({ mode, uploadId: 7, reviewIndex: 4, rebuildRequired: false,
      ownStreamHumanReview: { clipId: 7, artifactWindow: { start: 0, end: 260 } },
      aiReview: metadata.aiReview, editorial: metadata.editorial });
    expect(saved.copy.description).toBe('Complete conversation');
    expect(saved.grounding.audience).toEqual([{ id: 'D12', time: 30, text: 'Hello world' }]);
    expect(saved.renderedSubtitles.sourceSnapshot).toEqual(sourceSnapshot(metadata));
    expect(render.mock.calls[0][0]).toMatchObject({ start: 0, end: 260, mediaPath: metadata.source.mediaPath });
    expect(fs.readFileSync(metadata.source.srtPath, 'utf8')).toBe(initialSource);
    expect(fs.readFileSync(metadata.output.mediaPath, 'utf8')).toBe('original burned clip');
    expect(JSON.parse(fs.readFileSync(registryPath, 'utf8'))).toEqual(registry);
    const history = path.join(directory, 'subtitle_revisions', '7', 'history');
    expect(fs.readdirSync(history).map(name => fs.readFileSync(path.join(history, name), 'utf8'))).toContain(initial);
  });

  test('legacy manual cuts bind matching source subtitles on rebuild and reject subsequent source drift', async () => {
    metadata.mode = 'manual_clip_queue'; metadata.status = 'success';
    delete metadata.grounding; delete metadata.attributionReview; delete metadata.ownStreamHumanReview;
    save();
    const initial = fs.readFileSync(file, 'utf8');
    await expect(correct()).rejects.toThrow('explicit source review');
    expect(fs.readFileSync(file, 'utf8')).toBe(initial);
    await updateRevision(file, { ...options, action: 'prepare', start: 2, end: 50, sourceKind: 'live_speech' }, config);
    expect(load().manualRevisionSource.snapshot).toEqual(sourceSnapshot(metadata));
    expect(load().renderedSubtitles.cues.map(cue => cue.text)).toEqual(['Hello world']);
    await renderRevision(file, options, config);
    expect(load()).toMatchObject({ mode: 'manual_clip_queue', uploadId: 7, rebuildRequired: false });
    expect(fs.readFileSync(metadata.output.srtPath, 'utf8')).toContain('Hello world');
    fs.appendFileSync(metadata.source.srtPath, ' changed');
    await expect(updateRevision(file, { ...options, action: 'draft' }, config)).rejects.toThrow('source evidence changed');
  });

  test('legacy manual source adoption rejects a mismatch against the saved clip', async () => {
    metadata.mode = 'manual_clip_queue'; metadata.status = 'success';
    delete metadata.grounding; delete metadata.attributionReview; delete metadata.ownStreamHumanReview;
    save();
    const initial = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(metadata.source.srtPath, '1\n00:00:01,000 --> 00:10:01,000\nChanged words\n');
    await expect(updateRevision(file, { ...options, action: 'prepare', sourceKind: 'live_speech' }, config)).rejects.toThrow('no longer match');
    expect(fs.readFileSync(file, 'utf8')).toBe(initial);
    expect(render).not.toHaveBeenCalled();
  });

  test('topic review rejects source drift and cannot inherit old keyword approval for new copy', async () => {
    metadata.mode = 'local_review'; metadata.status = 'success';
    metadata.aiReview = { status: 'ready', sourceSha256: metadata.grounding.sourceSha256 };
    delete metadata.grounding; delete metadata.attributionReview; delete metadata.ownStreamHumanReview;
    save();
    const before = fs.readFileSync(file, 'utf8');
    const prepare = { ...options, action: 'prepare', start: 0, end: 70, sourceKind: 'live_speech' };
    await expect(updateRevision(file, { ...prepare, title: '"Unsupported new topic"' }, config)).rejects.toThrow('source support');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    fs.appendFileSync(metadata.source.srtPath, ' changed');
    await expect(updateRevision(file, prepare, config)).rejects.toThrow('source evidence changed');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('pending topics and registry index mismatches cannot enter the rendered revision path', async () => {
    metadata.mode = 'local_review'; metadata.status = 'pending_preflight'; save();
    await expect(updateRevision(file, { ...options, action: 'prepare' }, config)).rejects.toThrow('Unrendered keyword');
    metadata.status = 'success'; save();
    const registryPath = path.join(directory, 'registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({ clips: { 7: { metadataPath: file, reviewIndex: 5 } } }));
    await expect(updateRevision(file, { ...options, registryPath, action: 'prepare' }, config)).rejects.toThrow('review index');
  });

  test('explicitly added source XML is hash-bound and cannot be swapped or changed after preparation', async () => {
    metadata.mode = 'local_review'; metadata.status = 'success'; save();
    const xml = path.join(directory, 'source.xml');
    fs.writeFileSync(xml, '<i><d p="30,1,25,16777215,0,0,0,0">Hello audience</d></i>');
    await updateRevision(file, { ...options, action: 'prepare', xml, sourceKind: 'audience',
      title: '弹幕 Hello', description: 'The host reads audience chat' }, config);
    expect(load().source.xmlPath).toBe(xml);
    expect(load().renderedSubtitles.sourceSnapshot.xmlSha256).toBe(fileDigest(xml));
    expect(load().grounding.audience).toEqual([{ id: 'D1', time: 30, text: 'Hello audience' }]);
    const before = fs.readFileSync(file, 'utf8');
    await expect(updateRevision(file, { ...options, action: 'prepare', xml: path.join(directory, 'another.xml') }, config))
      .rejects.toThrow('Cannot replace');
    fs.appendFileSync(xml, '\n');
    await expect(renderRevision(file, options, config)).rejects.toThrow('sidecars changed');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(render).not.toHaveBeenCalled();
  });
});
