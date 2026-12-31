import * as fs from 'fs';
import { createHash } from 'node:crypto';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import { AdminClipStore } from './AdminClipStore';
import { AdminJobs } from './AdminJobs';
import { AdminFeedback } from './AdminFeedback';
import { atomicJson, readJson } from './AdminFiles';
import { isUnchangedReview, parseFeedbackPlan } from './AdminFeedbackPolicy';
import { AdminConfigStore } from './AdminConfigStore';
import { createAdminServer } from './AdminServer';
import { createFeedbackAgent, FeedbackCompletion, FeedbackToolCall } from './AdminFeedbackAgent';
import { createFeedbackCompletion } from './AdminFeedbackClient';
import { PreUploadPeerCoverageGate } from './AdminPreUploadPeerCoverage';

const roots: string[] = [];
function fixture(plan: any = {}, complete?: FeedbackCompletion, directFeedback = false,
  peerCoverageGate?: PreUploadPeerCoverageGate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-feedback-')); roots.push(root);
  const assets = path.join(root, 'recordings'); fs.mkdirSync(assets);
  const media = path.join(assets, 'clip.mp4'), cover = path.join(assets, 'cover.jpg'), srt = path.join(assets, 'clip.srt');
  const metadataPath = path.join(assets, 'clip.json'), registryPath = path.join(root, 'data/runtime/clip_upload_registry.json');
  fs.writeFileSync(media, 'media'); fs.writeFileSync(cover, 'cover'); fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\n建功\n');
  atomicJson(metadataPath, { mode: 'own_stream_fun_review', copy: { title: '美甲建构', description: '讨论建构', coverText: '建构不是贱狗' },
    grounding: { sourceKind: 'live_speech' }, output: { mediaPath: media, srtPath: srt, coverPath: cover } });
  atomicJson(registryPath, { clips: { '3354': { id: 3354, title: '美甲建构', description: '讨论建构', status: 'needs_review', reviewPending: true, mediaPath: media,
    coverPath: cover, srtPath: srt, metadataPath, reviewIssues: ['source_window_incomplete'] } } });
  const clips = new AdminClipStore(root, () => [assets]);
  const run = jest.fn(async (command, output) => {
    output(`${command.action} 完成\n`);
    const registry = readJson(registryPath), clip = registry.clips['3354'];
    if (['rebuild', 'cut', 'approve-review'].includes(command.action)) {
      const metadata = readJson(metadataPath);
      for (const [field, flag] of [['title', '--title'], ['description', '--description'], ['coverText', '--cover-text']]) {
        const at = command.args.indexOf(flag);
        if (at >= 0) { metadata.copy[field] = command.args[at + 1]; if (field !== 'coverText') clip[field] = command.args[at + 1]; }
      }
      atomicJson(metadataPath, metadata);
    }
    if (command.action === 'rebuild') clip.pendingRebuild = true;
    if (command.action === 'cut' || command.action === 'approve-review' || command.action === 'automatic-review') { clip.pendingRebuild = false; clip.reviewPending = false; clip.status = 'review'; }
    if (command.action === 'enqueue') {
      clip.status = 'queued';
      atomicJson(path.join(root, 'data/runtime/clip_upload_queue.json'), { jobs: [{ id: 'upload-test', status: 'pending', clipIds: [3354] }] });
    }
    atomicJson(registryPath, registry);
    return 0;
  });
  const jobs = new AdminJobs(path.join(root, 'jobs'), run), planner = jest.fn(async () => JSON.stringify(plan));
  const feedback = new AdminFeedback(clips, jobs, run, planner, complete && createFeedbackAgent(complete), directFeedback, peerCoverageGate);
  const token = 'a'.repeat(64), headers = { Authorization: `Bearer ${token}` };
  const app = createAdminServer({ clips, jobs, feedback, configs: new AdminConfigStore(root) }, token);
  const input = (note = '把“建功”改成“建构”，小岁本人发言，按原窗口制作') => ({ action: 'feedback-publish', note, publishApproved: true, revision: clips.detail('3354').revision });
  return { root, clips, run, jobs, planner, feedback, registryPath, metadataPath, srt, app, headers, input };
}

it('withdraws only the selected queued feedback and skips its execution even after resubmission', async () => {
  const f = fixture();
  let release!: () => void;
  f.jobs.submitOperation('wait', 'other', {}, () => new Promise(resolve => { release = () => resolve(0); }));
  const old = f.feedback.submit('3354', f.input('旧意见'));
  const cancel = () => request(f.app).post('/clips/3354/actions').set(f.headers).send({ action: 'cancel-feedback', jobId: old.id });
  expect((await cancel()).body).toMatchObject({ status: 'cancelled', note: '旧意见' });
  expect((await cancel()).status).toBe(200);
  const next = f.feedback.submit('3354', f.input('新意见'));
  expect((await cancel()).status).toBe(409);
  release(); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(1);
  expect(f.jobs.latest('feedback-publish', '3354')?.id).toBe(next.id);
  expect(readJson(path.join(f.root, 'jobs', old.id + '.json')).status).toBe('cancelled');
});

it('refuses withdrawal once execution starts', async () => {
  const f = fixture();
  const old = f.feedback.submit('3354', f.input());
  await Promise.resolve();
  expect(f.jobs.feedbackStatus('3354')).toBe('running');
  expect(() => f.jobs.cancelFeedback('3354', old.id)).toThrow('已开始处理');
  await f.jobs.flush();
});

function songFixture(plan: any = {}) {
  const f = fixture(plan);
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n我唱过谢谢吗\n');
  const metadata = readJson(f.metadataPath);
  metadata.type = 'stream_activity_submission'; metadata.source = { srtPath: f.srt };
  metadata.activities = [{ id: 'activity-1', kind: 'song', start: 1, end: 2 }];
  atomicJson(f.metadataPath, metadata); return f;
}

function candidateFixture(plan: any = {}, complete?: FeedbackCompletion) {
  const f = fixture(plan, complete), metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
  const output = metadata.output;
  delete metadata.grounding;
  Object.assign(metadata, { mode: 'topic_event', status: 'pending_preflight', source: { srtPath: f.srt },
    window: { start: 0, end: 2 }, editorial: { copyGrounding: { sourceKind: 'live_speech' } },
    aiReview: { status: 'needs_review', quality: { issues: ['未找到必要起因或收尾：G2'] },
      boundaryReview: { status: 'needs_review' } }, output: { srtPath: f.srt } });
  Object.assign(registry.clips['3354'], { pendingCut: true, mediaPath: '', coverPath: '', reviewPending: false, reviewIssues: [], status: 'pending_cut' });
  atomicJson(f.metadataPath, metadata); atomicJson(f.registryPath, registry);
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, write) => {
    const code = await original(command, write);
    if (command.action === 'cut') {
      const rendered = readJson(f.metadataPath), latest = readJson(f.registryPath);
      rendered.output = output;
      Object.assign(latest.clips['3354'], { pendingCut: false, mediaPath: output.mediaPath, coverPath: output.coverPath });
      atomicJson(f.metadataPath, rendered); atomicJson(f.registryPath, latest);
    }
    return code;
  });
  return f;
}
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function editorialRunner(f: ReturnType<typeof fixture>, precisionCode = 0) {
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, write) => {
    if (command.action === 'precision') {
      write('PRECISION_RESULT: ' + JSON.stringify({ id: 3354, status: precisionCode ? 'failed' : 'pending_review',
        qaStatus: precisionCode ? 'failed' : 'passed', metadataPath: f.metadataPath }) + '\n');
      return precisionCode;
    }
    const code = await original(command, write);
    if (command.action === 'select-precision') {
      const metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
      metadata.creativeResult = { status: 'edited' }; metadata.qaResult = { status: 'passed' };
      registry.clips['3354'].precisionSelection = { revisionPath: path.dirname(f.metadataPath) };
      atomicJson(f.metadataPath, metadata); atomicJson(f.registryPath, registry);
    }
    if (command.action === 'coordinate-comment') {
      const metadata = readJson(f.metadataPath);
      metadata.coordinateCommentApproval = { authority: 'feedback' };
      metadata.copy.commentSuggestions = [{ timestamp: '00:00', content: '建功' }];
      atomicJson(f.metadataPath, metadata);
    }
    return code;
  });
}

it('attempts requested precision omitted by planning and holds a failed render before enqueue', async () => {
  const f = fixture({ title: '等到最后一句才回答' }, undefined, true);
  f.feedback.submit('3354', f.input('怎么最关键的在最后一句，能精切一下吗。或者发完以后评论区发坐标'));
  await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).not.toContain('enqueue');
  expect(f.run.mock.calls.map(([command]) => command.action)).toContain('precision');
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('精切制作或质检未通过') });
});

it.each(['covered', 'needs_review', 'platform_unavailable'])('stops %s before either Web precision command starts', async kind => {
  const gate: PreUploadPeerCoverageGate = { check: jest.fn().mockResolvedValue({
    status: kind === 'covered' ? 'covered' : 'needs_review', cached: false, reason: '需先核对',
    decision: { failureKind: kind, support: { status: 'recorded', actions: { like: 'confirmed', repost: 'unknown_no_replay' } } }
  }) };
  const f = fixture({ precision: true }, undefined, true, gate);
  editorialRunner(f);
  await request(f.app).post('/clips/3354/actions').set(f.headers).send({ ...f.input('只做精切'), action: 'precision' }).expect(202);
  await f.jobs.flush();
  const single = f.jobs.latest('precision', '3354');
  expect(single).toMatchObject({ status: 'failed', output: expect.stringContaining('暂停精切') });
  if (kind === 'covered') {
    expect(single?.output).toContain('转发结果未知');
    expect(single?.output).not.toContain('已执行支持');
  }
  expect(f.run).not.toHaveBeenCalled();
  f.feedback.submit('3354', f.input('精切一下，把无关等待删掉')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('暂停精切') });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);
  expect((gate.check as jest.Mock).mock.calls.map(args => args[4])).toEqual(['precision', 'precision']);
});

it('checks the source before feedback precision and checks the selected final before enqueue', async () => {
  const gate: PreUploadPeerCoverageGate = { check: jest.fn().mockResolvedValueOnce({ status: 'original', cached: false })
    .mockResolvedValueOnce({ status: 'covered', cached: false, reason: '另一个 UP 刚刚发布' }) };
  const f = fixture({ precision: true }, undefined, true, gate); editorialRunner(f);
  f.feedback.submit('3354', f.input('精切一下，把无关等待删掉')); await f.jobs.flush();
  expect((gate.check as jest.Mock).mock.calls.map(args => args[4])).toEqual(['precision', 'upload']);
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'precision', 'select-precision']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('另一个 UP') });
});

it('precision override applies to the peer reviewed on screen and stops if a new peer appears', async () => {
  const peer = { bvid: 'BV1peer00001' };
  const approved = { status: 'covered', reason: '已逐条核对', cached: true, decision: { peer, matches: [peer] } };
  const gate = { check: jest.fn().mockResolvedValueOnce({ ...approved, decision: {
    peer, matches: [peer, { bvid: 'BV1peer00003', status: 'irrelevant' }, { bvid: 'BV1peer00004', status: 'own_account' }]
  } }).mockResolvedValueOnce({
    ...approved, decision: { matches: [peer, { bvid: 'BV1peer00002' }] }
  }) };
  const f = fixture({}, undefined, true, gate);
  f.clips.savePreUploadPeerCoverage('3354', approved);
  f.run.mockResolvedValue(0);
  const input = { ...f.input('只制作一个本地精切版本'), action: 'precision', peerCoverageOverride: true };
  f.feedback.submitPrecision('3354', input); await f.jobs.flush();
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.clips.latestPeerCoverageOverride('3354')).toMatchObject({ bvids: [peer.bvid], checkpoint: 'precision' });
  f.feedback.submitPrecision('3354', input); await f.jobs.flush();
  expect(f.jobs.latest('precision', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('同题证据已变化') });
  expect(f.run).toHaveBeenCalledTimes(1);
});

it('Web precision revalidates the revision after peer lookup before paying for the edit', async () => {
  const gate: PreUploadPeerCoverageGate = { check: jest.fn(async () => {
    fs.appendFileSync(f.srt, '\nchanged');
    return { status: 'original' as const, cached: false, reason: '已查' };
  }) };
  const f = fixture({}, undefined, true, gate);
  f.feedback.submitPrecision('3354', { ...f.input('仅精切'), action: 'precision' }); await f.jobs.flush();
  expect(f.jobs.latest('precision', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('已变化') });
  expect(f.run).not.toHaveBeenCalled();
});

it('renders and selects passed precision under the same ID before enqueueing feedback', async () => {
  const f = fixture({ precision: true }, undefined, true); editorialRunner(f);
  f.feedback.submit('3354', f.input('精切一下，把无关等待删掉')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'precision', 'select-precision', 'enqueue']);
  const selection = f.run.mock.calls[2][0];
  expect(selection.args).toEqual(expect.arrayContaining(['--id', '3354', '--revision', path.dirname(f.metadataPath), '--feedback-authorized']));
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('uses the explicitly permitted coordinate alternative after precision fails', async () => {
  const f = fixture({ precision: true, coordinateComment: { cue: 1, content: '建功' } }, undefined, true);
  editorialRunner(f, 1);
  f.feedback.submit('3354', f.input('精切一下，或者发完以后评论区发坐标')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'precision', 'coordinate-comment', 'enqueue']);
  expect(f.run.mock.calls[2][0].args).toEqual(expect.arrayContaining(['--cue', '1', '--content', '建功', '--feedback-authorized']));
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('holds a failed precision with no allowed alternative and never enqueues the baseline', async () => {
  const f = fixture({ precision: true }, undefined, true); editorialRunner(f, 1);
  f.feedback.submit('3354', f.input('精切一下')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'precision']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('精切制作或质检未通过') });
});

it('an explicit Web choice publishes the retained ordinary fallback without forcing a precision retry or new score', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath);
  Object.assign(metadata, { uploadReady: false, precisionRequired: true, editorialStyle: { status: 'kept_original' },
    creativeResult: { status: 'kept_original' }, curation: { status: 'budget', reason: '人工候补' } });
  atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toContain('--feedback-authorized');
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('returns the persisted boundary recovery failure to the editor after a failed candidate cut', async () => {
  const f = candidateFixture();
  f.run.mockImplementation(async (command, output) => {
    output('cut failed\n');
    const metadata = readJson(f.metadataPath);
    metadata.candidateRecovery = { status: 'failed', error: '收尾仍在原始ASR段内：G3 / R2',
      original: { privateSourcePath: 'not-for-editor' } };
    atomicJson(f.metadataPath, metadata);
    return 2;
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed',
    output: expect.stringContaining('收尾仍在原始ASR段内：G3 / R2') });
  expect(f.clips.feedbackDetail('3354').evidence.candidateRecovery).toEqual({
    status: 'failed', error: '收尾仍在原始ASR段内：G3 / R2' });
  expect(f.run).toHaveBeenCalledTimes(1);
});

const agentCall = (name: string, args: unknown = {}) => ({ content: null, tool_calls: [{ id: `call_${name}`,
  type: 'function', function: { name, arguments: JSON.stringify(args) } } as FeedbackToolCall] });

it('resolves a missing song name before processing a bare direct publication request', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath);
  Object.assign(metadata, { type: 'stream_activity_submission', kind: 'songs', source: { srtPath: f.srt },
    activities: [{ id: 'known-song', kind: 'song', name: '已有歌名', start: 0, end: 1 },
      { id: 'activity-1', kind: 'song', name: null, start: 1, end: 2 }] });
  atomicJson(f.metadataPath, metadata);
  const evidencePath = path.join(path.dirname(f.metadataPath), 'song-evidence.json');
  atomicJson(evidencePath, { items: [{ activityId: 'activity-1', name: '屑屑' }] });
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, output) => {
    if (command.action === 'identify-songs') {
      output(`ACTIVITY_SONG_IDENTIFICATION_RESULT ${JSON.stringify({ identified: ['activity-1'], evidencePath })}\n`);
      return 0;
    }
    return original(command, output);
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['identify-songs', 'restyle', 'approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toContain('--unresolved-only');
  expect(f.run.mock.calls[1][0].args).toEqual(expect.arrayContaining(['--title-evidence', evidencePath]));
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('keeps an unresolved song pending when song identification cannot find supported names', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath);
  Object.assign(metadata, { type: 'stream_activity_submission', kind: 'songs', source: { srtPath: f.srt },
    activities: [{ id: 'activity-1', kind: 'song', name: null, start: 0, end: 2 }] });
  atomicJson(f.metadataPath, metadata);
  f.run.mockImplementation(async (_command, output) => {
    output(`ACTIVITY_SONG_IDENTIFICATION_RESULT ${JSON.stringify({ identified: [],
      unresolved: [{ activityId: 'activity-1', reason: '多首不同歌曲均有歌词支持，需继续排查串歌或边界' }] })}\n`);
    return 0;
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['identify-songs']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed',
    output: expect.stringContaining('activity-1：多首不同歌曲均有歌词支持，需继续排查串歌或边界') });
});

it('reads an earlier same-recording window outside default context before applying earlier-start feedback', async () => {
  let turn = 0;
  const complete: FeedbackCompletion = jest.fn(async (messages, tools) => {
    expect(tools.find(item => item.function.name === 'read_source_context')!.function.parameters.properties).not.toHaveProperty('activityId');
    if (turn++ === 0) return agentCall('inspect_clip');
    if (turn === 2) return agentCall('read_source_context', { start: 10, end: 30, query: '弟子' });
    if (turn === 3) {
      expect(messages[messages.length - 1].content).toContain('吓破胆的弟子');
      return agentCall('revise_and_review', { plan: { start: 10, end: 402 } });
    }
    return agentCall('enqueue_submission');
  });
  const f = fixture({}, complete, true), metadata = readJson(f.metadataPath);
  fs.writeFileSync(f.srt, '1\n00:00:10,000 --> 00:00:12,000\n吓破胆的弟子\n\n2\n00:06:40,000 --> 00:06:42,000\n取得护腕\n');
  metadata.source = { srtPath: f.srt }; metadata.window = { start: 400, end: 402 };
  atomicJson(f.metadataPath, metadata);
  expect(f.clips.feedbackDetail('3354').source.subtitles).not.toContain('吓破胆的弟子');
  f.feedback.submit('3354', f.input('往前切，从寻找吓破胆的弟子开始')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--start', '10', '--end', '402']));
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(() => f.clips.feedbackSourceSubtitles('3354', 0, 901)).toThrow('15 分钟');
  expect(() => f.clips.feedbackSourceSubtitles('3354', -1, 10)).toThrow('有效');
});

it('does not publish earlier-start feedback when the plan retains the original start', async () => {
  const f = fixture({ start: 400, end: 401 }, undefined, true), metadata = readJson(f.metadataPath);
  fs.writeFileSync(f.srt, '1\n00:06:40,000 --> 00:06:42,000\n取得护腕\n');
  metadata.source = { srtPath: f.srt }; metadata.window = { start: 400, end: 402 };
  atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('往前切，从寻找弟子开始')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed' });
  expect(f.run).not.toHaveBeenCalled();
});

it('continues after provider failure following a completed modification without repeating the modification or enqueue', async () => {
  const response = (name: string, args = {}) => ({ ok: true, json: async () => ({ status: 'completed', output: [
    { type: 'function_call', call_id: `call_${name}`, name, arguments: JSON.stringify(args) }
  ] }) });
  const transport = jest.fn().mockResolvedValueOnce(response('inspect_clip'))
    .mockResolvedValueOnce(response('revise_and_review', { plan: { title: '保留手写标题' } }))
    .mockResolvedValueOnce({ ok: false, status: 502 }).mockResolvedValueOnce({ ok: false, status: 502 })
    .mockResolvedValueOnce(response('enqueue_submission'));
  const complete = createFeedbackCompletion({ ai: { text: { retry: { baseDelayMs: 0, jitterRatio: 0 }, daiYu: {
    apiKey: 'primary', baseUrl: 'https://primary.example', apiMode: 'responses', fallbackProvider: 'tuZi', fallbackProviderApiMode: 'responses'
  }, tuZi: { apiKey: 'secondary', baseUrl: 'https://secondary.example' } } } }, transport as any);
  const f = fixture({}, complete, true);
  f.feedback.submit('3354', { ...f.input('改标题后投'), title: '保留手写标题' }); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  const history = JSON.parse(transport.mock.calls[4][1].body).input;
  expect(history).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_revise_and_review' }));
  expect(transport.mock.calls[4][0]).toBe('https://secondary.example/v1/responses');
});

it('uses explicit feedback acceptance for an existing video without rerendering or asking AI to approve it', async () => {
  const f = fixture({}, undefined, true);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toContain('--feedback-authorized');
  expect(f.run.mock.calls.flatMap(([command]) => command.args)).not.toContain('--automatic-review');
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.planner).not.toHaveBeenCalled();
});

it('accepts a new feedback submission after an earlier successful upload job was cancelled and acknowledged', async () => {
  const f = fixture({}, undefined, true);
  const first = f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  const queuePath = path.join(f.root, 'data/runtime/clip_upload_queue.json');
  atomicJson(queuePath, { jobs: [{ id: 'upload-test', status: 'running', clipIds: [3354],
    cancellationRequests: { 3354: { reason: '人工撤回' } } }] });
  expect(() => f.feedback.submit('3354', f.input('投'))).toThrow('已在投稿队列');
  const record = readJson(f.registryPath); record.clips['3354'].status = 'review';
  record.clips['3354'].uploadCancellation = { jobId: 'upload-test', reason: '人工撤回' };
  atomicJson(f.registryPath, record);
  atomicJson(queuePath, { jobs: [{ id: 'upload-test', status: 'cancelled', clipIds: [3354], cancellationAcknowledgedIds: [3354] }] });
  const retry = f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(retry.id).not.toBe(first.id);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue', 'approve-review', 'enqueue']);
});

it('resumes a ready revision by retrying only enqueue after the first enqueue attempt fails', async () => {
  const f = fixture({}, undefined, true);
  let enqueueAttempts = 0;
  f.run.mockImplementation(async (command, output) => {
    output(`${command.action} 完成\n`);
    const registry = readJson(f.registryPath), clip = registry.clips['3354'];
    if (command.action === 'approve-review') { clip.reviewPending = false; clip.status = 'review'; }
    if (command.action === 'enqueue') {
      enqueueAttempts++;
      if (enqueueAttempts > 1) clip.status = 'queued';
    }
    atomicJson(f.registryPath, registry);
    return command.action === 'enqueue' && enqueueAttempts === 1 ? 2 : 0;
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed' });
  const retry = f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(retry.id).not.toBeUndefined();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', phase: '已加入投稿队列' });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue', 'enqueue']);
});

it('reprocesses the current ready copy when a failed retry has a stale saved plan', async () => {
  const f = fixture({}, undefined, true);
  let enqueueAttempts = 0;
  f.run.mockImplementation(async (command, output) => {
    output(`${command.action} 完成\n`);
    const registry = readJson(f.registryPath), clip = registry.clips['3354'];
    if (command.action === 'approve-review') {
      const metadata = readJson(f.metadataPath);
      for (const [field, flag] of [['title', '--title'], ['description', '--description'], ['coverText', '--cover-text']]) {
        const at = command.args.indexOf(flag);
        if (at >= 0) { metadata.copy[field] = command.args[at + 1]; if (field !== 'coverText') clip[field] = command.args[at + 1]; }
      }
      clip.reviewPending = false; clip.status = 'review';
      atomicJson(f.metadataPath, metadata);
    }
    if (command.action === 'enqueue') {
      enqueueAttempts++;
      if (enqueueAttempts > 1) clip.status = 'queued';
    }
    atomicJson(f.registryPath, registry);
    return command.action === 'enqueue' && enqueueAttempts === 1 ? 2 : 0;
  });
  f.feedback.submit('3354', { ...f.input('投'), title: '第一版标题' }); await f.jobs.flush();
  const registry = readJson(f.registryPath), metadata = readJson(f.metadataPath);
  registry.clips['3354'].title = '当前成片标题'; metadata.copy.title = '当前成片标题';
  atomicJson(f.registryPath, registry); atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded' });
  expect(f.jobs.latest('feedback-publish', '3354')?.output).toContain('按当前版本重新处理反馈');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue', 'approve-review', 'enqueue']);
});

it('runs the peer-coverage gate for direct feedback and pauses on unresolved coverage', async () => {
  const peerCoverageGate: PreUploadPeerCoverageGate = {
    check: jest.fn(async () => ({ status: 'needs_review' as const, reason: '证据不足', cached: false }))
  };
  const f = fixture({}, undefined, true, peerCoverageGate);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('证据不足') });
  expect(peerCoverageGate.check).toHaveBeenCalledTimes(1);
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);
});

it('continues direct feedback publication when the Bilibili coverage call is unavailable', async () => {
  const peerCoverageGate: PreUploadPeerCoverageGate = {
    check: jest.fn(async () => ({ status: 'needs_review' as const, reason: 'B站查询冷却中，请稍后重试', cached: false,
      decision: { candidateId: '3354', inputDigest: 'digest', status: 'needs_review' as const,
        failureKind: 'platform_unavailable' as const, reason: 'B站查询冷却中，请稍后重试' } }))
  };
  const f = fixture({}, undefined, true, peerCoverageGate);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', output: expect.stringContaining('调用失败') });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
});

it('pauses a direct feedback publication for covered peer content, then allows a reviewed override', async () => {
  const evidence = { status: 'covered' as const, reason: '已确认同题：BV1peer00001',
    decision: { peer: { bvid: 'BV1peer00001' } } };
  const peerCoverageGate: PreUploadPeerCoverageGate = {
    check: jest.fn()
      .mockResolvedValueOnce({ ...evidence, cached: false })
      .mockResolvedValueOnce({ ...evidence, cached: true })
  };
  const f = fixture({}, undefined, true, peerCoverageGate);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('已确认同题') });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);

  f.clips.savePreUploadPeerCoverage('3354', evidence);
  f.feedback.submit('3354', { ...f.input('投'), peerCoverageOverride: true }); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded' });
  expect(peerCoverageGate.check).toHaveBeenCalledTimes(2);
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
});

it('allows a reviewed override when pre-upload peer evidence is only pending human review', async () => {
  const peerCoverageGate: PreUploadPeerCoverageGate = {
    check: jest.fn(async () => ({ status: 'needs_review' as const, reason: '已发现疑似同题成片 BV1peer00002《矮人联盟合唱poker face》，但对方字幕不可用或不完整，待人工核查后决定是否自制', cached: false,
      decision: { candidateId: '3354', inputDigest: 'digest', status: 'needs_review' as const,
        failureKind: 'evidence_incomplete' as const, reason: '对方字幕不可用或不完整',
        matches: [{ bvid: 'BV1peer00002', status: 'subtitle_unavailable', title: '矮人联盟合唱poker face' }] } }))
  };
  const f = fixture({}, undefined, true, peerCoverageGate);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('待人工核查') });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);

  f.clips.savePreUploadPeerCoverage('3354', await (peerCoverageGate.check as jest.Mock).mock.results[0].value);
  f.feedback.submit('3354', { ...f.input('投'), peerCoverageOverride: true }); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', output: expect.stringContaining('人工已复核同题待核证据') });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.clips.detail('3354').evidence.peerCoverageOverride).toMatchObject({ id: '3354', bvids: ['BV1peer00002'] });
});

it('does not treat a raw override as review of a previously unseen peer at upload', async () => {
  const f = fixture({}, undefined, true, { check: jest.fn().mockResolvedValue({
    status: 'covered', reason: '另一个 UP 刚刚发布', cached: false, decision: { peer: { bvid: 'BV1peer00001' } }
  }) });
  f.feedback.submit('3354', { ...f.input('投'), peerCoverageOverride: true }); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('同题证据已变化') });
  expect(f.clips.latestPeerCoverageOverride('3354')).toBeUndefined();
  expect(f.run.mock.calls.map(([command]) => command.action)).not.toContain('enqueue');
});

it('refuses a reviewed override when the coverage lookup itself was unavailable', async () => {
  const peerCoverageGate: PreUploadPeerCoverageGate = {
    check: jest.fn(async () => ({ status: 'needs_review' as const, reason: 'B站查询冷却中，请稍后重试', cached: false,
      decision: { candidateId: '3354', inputDigest: 'digest', status: 'needs_review' as const,
        failureKind: 'platform_unavailable' as const, reason: 'B站查询冷却中，请稍后重试' } }))
  };
  const f = fixture({ title: '美甲建构', description: '讨论建构', coverText: '建构不是贱狗', sourceKind: 'live_speech' }, undefined, false, peerCoverageGate);
  f.feedback.submit('3354', { ...f.input('按意见修改并投稿'), peerCoverageOverride: true }); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('不能人工放行') });
  expect(f.clips.detail('3354').evidence.peerCoverageOverride).toBeUndefined();
});

it('retries rendering under the same ID when the previous feedback left an unfinished rebuild', async () => {
  const f = fixture({}, undefined, true);
  const run = f.run.getMockImplementation()!;
  let cutAttempts = 0;
  f.run.mockImplementation(async (command, output) => {
    if (command.action === 'cut' && ++cutAttempts === 1) {
      output('Cannot determine clip-local video resolution'); return 2;
    }
    const code = await run(command, output);
    if (command.action === 'cut') {
      const registry = readJson(f.registryPath); registry.clips['3354'].pendingCut = false;
      atomicJson(f.registryPath, registry);
    }
    return code;
  });
  const metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
  metadata.selectionRejection = { reason: 'editorial_deferred' };
  registry.clips['3354'].pendingCut = true;
  atomicJson(f.metadataPath, metadata); atomicJson(f.registryPath, registry);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('failed');
  expect(f.run.mock.calls.some(([command]) => command.action === 'enqueue')).toBe(false);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(cutAttempts).toBe(2);
  expect(f.run.mock.calls.filter(([command]) => command.action === 'enqueue')).toHaveLength(1);
});

it('keeps queued feedback valid when another clip refreshes the batch registration timestamp', async () => {
  const f = fixture({}, undefined, true);
  let release!: () => void;
  f.jobs.submitOperation('preview', 'other', {}, async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return 0;
  });
  await Promise.resolve();
  const input = f.input('投');
  f.feedback.submit('3354', input);
  const registry = readJson(f.registryPath);
  registry.clips['3354'].updatedAt = '2026-10-24T03:09:11Z';
  atomicJson(f.registryPath, registry);
  expect(f.clips.detail('3354').revision).toBe(input.revision);
  expect(f.clips.detail('3354').clip.updatedAt).toBe('2026-10-24T03:09:11Z');
  release(); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it.each(['title', 'reviewIssues', 'status'])('still rejects queued feedback after the registered %s changes', async field => {
  const f = fixture({}, undefined, true);
  let release!: () => void;
  f.jobs.submitOperation('preview', 'other', {}, async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return 0;
  });
  await Promise.resolve();
  f.feedback.submit('3354', f.input('投'));
  const registry = readJson(f.registryPath);
  registry.clips['3354'][field] = { title: '外部修改标题', reviewIssues: ['source_changed'], status: 'uploaded' }[field];
  atomicJson(f.registryPath, registry);
  release(); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('已变化') });
  expect(f.run).not.toHaveBeenCalled();
});

it.each(['subtitles', 'media', 'review'])('still rejects queued feedback after the actual %s changes', async field => {
  const f = fixture({}, undefined, true);
  let release!: () => void;
  f.jobs.submitOperation('preview', 'other', {}, async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return 0;
  });
  await Promise.resolve();
  f.feedback.submit('3354', f.input('投'));
  if (field === 'subtitles') fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n新字幕\n');
  if (field === 'media') fs.appendFileSync(f.clips.asset('3354', 'media')!, 'changed media');
  if (field === 'review') {
    const metadata = readJson(f.metadataPath);
    metadata.publicationReview = { status: 'needs_review', issues: ['source_changed'] };
    atomicJson(f.metadataPath, metadata);
  }
  release(); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('已变化') });
  expect(f.run).not.toHaveBeenCalled();
});

it.each(['planner', 'agent'])('prepares missing public copy before a bare publish request using the %s', async mode => {
  const plan = { description: '讨论美甲建构', coverText: '美甲建构' };
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockImplementationOnce(async messages => {
      expect(messages[0].content).toContain('缺失文案须根据当前片内证据补齐，保留已有标题和范围');
      expect(messages[0].content).toContain('本次计划必填文案字段：description、coverText');
      return agentCall('inspect_clip');
    })
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: {} }))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: {} }))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: {} }))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan }))
    .mockResolvedValueOnce(agentCall('enqueue_submission'));
  const f = fixture(plan, mode === 'agent' ? complete : undefined, true);
  const metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
  metadata.copy.description = ''; metadata.copy.coverText = '';
  registry.clips['3354'].description = '';
  atomicJson(f.metadataPath, metadata); atomicJson(f.registryPath, registry);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining([
    '--title', '美甲建构', '--description', plan.description, '--cover-text', plan.coverText, '--feedback-authorized'
  ]));
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', note: '投', plan });
  expect(f.clips.detail('3354').title).toBe('美甲建构');
  if (mode === 'agent') expect(complete).toHaveBeenCalledTimes(6);
  else expect(f.planner).toHaveBeenCalledTimes(1);
});

it('uses directly supplied missing copy without model planning for a bare publish request', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
  metadata.copy.description = ''; metadata.copy.coverText = ''; registry.clips['3354'].description = '';
  atomicJson(f.metadataPath, metadata); atomicJson(f.registryPath, registry);
  f.feedback.submit('3354', { ...f.input('投'), description: '讨论美甲建构', coverText: '美甲建构' });
  await f.jobs.flush();
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('applies the requested changes before feedback-authorized rendering and enqueues without AI gating', async () => {
  const f = fixture({ title: '用户指定的新标题', corrections: [{ from: '建功', to: '建构' }] }, undefined, true);
  f.feedback.submit('3354', f.input()); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'correct', 'cut', 'enqueue']);
  for (const [command] of f.run.mock.calls.filter(([command]) => ['rebuild', 'cut'].includes(command.action))) {
    expect(command.args).toContain('--feedback-authorized');
    expect(command.args).not.toContain('--automatic-review');
  }
  expect(f.clips.detail('3354').title).toBe('用户指定的新标题');
});

it('does not enqueue after feedback-authorized media creation fails', async () => {
  const f = fixture({ title: '用户指定标题', corrections: [{ from: '建功', to: '建构' }] }, undefined, true), original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, output) => command.action === 'cut' ? 2 : original(command, output));
  f.feedback.submit('3354', f.input()); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'correct', 'cut']);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('failed');
});

it('applies an explicit title to an existing highlight-first video without rebuilding its source window', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath);
  metadata.editorialStyle = { selected: 'highlight_first', status: 'completed' };
  metadata.window = { start: 10, end: 12, duration: 5.2 };
  atomicJson(f.metadataPath, metadata);
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, output) => {
    if (command.action === 'rebuild') { output('Clip subtitles exceed the source window'); return 2; }
    return original(command, output);
  });
  f.feedback.submit('3354', { ...f.input('投'), title: '用户手写的新标题' }); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--title', '用户手写的新标题', '--feedback-authorized']));
  expect(f.clips.detail('3354').title).toBe('用户手写的新标题');
  expect(readJson(f.metadataPath).window.duration).toBe(5.2);
});

function collabFixture() {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
  const sha256 = createHash('sha256').update(fs.readFileSync(f.srt)).digest('hex');
  Object.assign(metadata, {
    type: 'cross_room_collab', mode: 'cross_room_collab', duration: 2, source: { multiSource: true },
    collab: { sha256: { srt: sha256 }, burnedSubtitles: { mode: 'burned', path: f.srt, sha256 } },
    candidateSubtitles: { path: f.srt, sha256, revision: 1 }
  });
  delete metadata.output.srtPath;
  Object.assign(registry.clips['3354'], { srtPath: '', candidateSrtPath: f.srt, candidateSrtSha256: sha256 });
  atomicJson(f.metadataPath, metadata);
  atomicJson(f.registryPath, registry);
  return f;
}

it('retries a manually titled multi-camera cut with burned subtitles and no second player track', async () => {
  const f = collabFixture();
  const body = { title: '拿着地图出发，怎么还多了一个葫芦？', description: '六个视角' };
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementationOnce(async () => 2);
  f.feedback.submit('3354', { ...f.input('投'), ...body });
  await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('failed');
  f.run.mockImplementation(async (command, output) => {
    if (command.action === 'approve-review') {
      const metadata = readJson(f.metadataPath);
      Object.assign(metadata.output, { srtPath: f.srt, burnedSubtitles: true });
      atomicJson(f.metadataPath, metadata);
    }
    return original(command, output);
  });
  f.feedback.submit('3354', { ...f.input('投'), ...body });
  await f.jobs.flush();
  expect(f.run.mock.calls.map(([cmd]) => cmd.action)).toEqual(['approve-review', 'approve-review', 'enqueue']);
  expect(f.run.mock.calls[1][0].args).toEqual(expect.arrayContaining(['--title', body.title, '--description', body.description, '--feedback-authorized']));
  expect(f.clips.detail('3354')).toMatchObject({ title: body.title, mediaSubtitles: false });
  expect(f.clips.asset('3354', 'subtitles')).toBe(f.srt);
});

it.each(['missing', 'edited', 'unbound', 'pending', 'ordinary'])('does not mistake a %s subtitle draft for a burned collab revision', async reason => {
  const f = collabFixture(), m = readJson(f.metadataPath);
  if (reason === 'missing') fs.unlinkSync(f.srt);
  if (reason === 'edited') fs.appendFileSync(f.srt, '修改后的文字');
  if (reason === 'unbound') delete m.collab.burnedSubtitles;
  if (reason === 'pending') m.rebuildRequired = true;
  if (reason === 'ordinary') m.type = m.mode = 'own_stream_fun_review';
  atomicJson(f.metadataPath, m);
  f.feedback.submit('3354', f.input('投'));
  await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('failed');
  expect(f.run).not.toHaveBeenCalled();
});

it('passes reviewed tags through the direct feedback approval path without rebuilding media', async () => {
  const f = fixture({}, undefined, true);
  expect(() => f.feedback.submit('3354', { ...f.input('投'), tags: Array.from({ length: 11 }, (_, i) => '词' + i).join(',') })).toThrow('10');
  f.feedback.submit('3354', { ...f.input('投'), tags: '小岁, Rat Game' }); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--tags', '小岁,Rat Game', '--feedback-authorized']));
});

it('repairs a legacy split tag from the original selection during feedback review', async () => {
  const f = fixture({}, undefined, true), registry = readJson(f.registryPath);
  registry.clips['3354'].tags = ['Rat', 'Game', ...Array.from({ length: 9 }, (_, i) => '标签' + i)];
  atomicJson(f.registryPath, registry);
  atomicJson(f.metadataPath, { ...readJson(f.metadataPath), originalSelectionRejection: { tags: ['Rat Game'] } });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls[0][0].args).toContain(['Rat Game', ...registry.clips['3354'].tags.slice(2)].join(','));
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it.each([false, true])('restores a composed clip to source order before extending its ending (direct feedback: %s)', async directFeedback => {
  const f = fixture({ start: 0, end: 4 }, undefined, directFeedback), metadata = readJson(f.metadataPath);
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n建功\n\n2\n00:00:02,000 --> 00:00:04,000\n后续回应说完了\n');
  metadata.source = { srtPath: f.srt };
  metadata.window = { start: 0, end: 2, duration: 5.26 };
  metadata.editorialTimeline = { version: 1, segments: [] };
  metadata.editorialStyle = { selected: 'highlight_first', status: 'completed' };
  atomicJson(f.metadataPath, metadata);
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, output) => {
    if (command.action === 'rebuild' && !command.args.includes('--ordinary')) {
      output('Editorial timeline rebuild requires --ordinary to restore source order before correcting subtitles');
      return 2;
    }
    return original(command, output);
  });
  f.feedback.submit('3354', f.input('结尾话题没说完，得往后切')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--ordinary', '--start', '0', '--end', '4']));
  expect(f.run.mock.calls[1][0].args).toContain(directFeedback ? '--feedback-authorized' : '--automatic-review');
});

it('recovers source context for a rejected candidate whose formal window was lost', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath);
  metadata.selectionRejection = { reason: 'missing_selected_candidate_detail' };
  metadata.window = { start: null, end: null };
  metadata.reviewPresentation = { window: { start: 0, end: 2 } };
  metadata.source = { srtPath: f.srt };
  atomicJson(f.metadataPath, metadata);
  const context = f.clips.feedbackDetail('3354');
  expect(context.source.subtitles).toContain('建功');
  expect(context.evidence.recallWindow).toEqual({ start: 0, end: 2 });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--replan', '--start', '0', '--end', '2', '--feedback-authorized']));
});

it('continues a feedback retry when its exact replacement is already saved across subtitle cues', async () => {
  const f = fixture({ corrections: [{ from: '人脸萌', to: '冷脸萌' }] }, undefined, true), metadata = readJson(f.metadataPath);
  metadata.renderedSubtitles = { cues: [{ text: '像冷脸' }, { text: '萌' }] };
  atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('“人脸萌”应该为“冷脸萌”')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('executes every confirmed name variant through literal correct commands before rendering and enqueueing', async () => {
  const corrections = ['石手心汤', '石手心肠', '石手先生'].map(from => ({ from, to: '时守星沙' }));
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockImplementationOnce(async messages => {
      expect(messages[0].content).toContain(JSON.stringify(corrections));
      return agentCall('inspect_clip');
    }).mockResolvedValueOnce(agentCall('revise_and_review', { plan: { corrections: [corrections[0]] } }))
    .mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ ready: true });
      return agentCall('enqueue_submission');
    });
  const f = fixture({}, complete, true);
  fs.writeFileSync(f.srt, `1\n00:00:00,000 --> 00:00:02,000\n石手心汤 石手心汤 石手心肠 石手先生\n`);
  f.feedback.submit('3354', f.input('里面的“石手xx”都是时守星沙。')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'correct', 'correct', 'correct', 'cut', 'enqueue']);
  const commands = f.run.mock.calls.map(([command]) => command).filter(command => command.action === 'correct');
  commands.forEach((command, index) => {
    expect(command.args).toEqual(expect.arrayContaining(['--from', corrections[index].from, '--to', '时守星沙']));
    expect(command.args).not.toContain('--cue');
  });
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', plan: { corrections } });
});

it('returns fresh review reasons and cited human checks so the editor can repair copy before enqueue', async () => {
  const reason = '标题中的人物称呼缺乏片内证据，可省略人名保留请化妆师的事件';
  const humanChecks = [{ question: '这个称呼是否确实是某人？', cueIds: ['G2'],
    evidence: [{ id: 'G2', start: 1, end: 2, text: '今天找了化妆师' }] }];
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: { title: '某人请了化妆师' } }))
    .mockImplementationOnce(async messages => {
      const result = JSON.parse(messages.at(-1)!.content!);
      expect(result).toMatchObject({ ready: false, review: { attribution: ['model_requires_review'] },
        reviewDetails: { attribution: { status: 'needs_review', reason, humanChecks },
          publication: { status: 'needs_review', issues: ['attribution_not_passed'] } } });
      expect(JSON.stringify(result)).not.toContain('privateSourcePath');
      return agentCall('revise_and_review', { plan: { title: '请化妆师，只因要见很多人' } });
    }).mockResolvedValueOnce(agentCall('enqueue_submission'));
  const f = fixture({}, complete), original = f.run.getMockImplementation()!;
  let cuts = 0;
  f.run.mockImplementation(async (command, output) => {
    const code = await original(command, output);
    if (command.action === 'cut') {
      const metadata = readJson(f.metadataPath), registry = readJson(f.registryPath);
      const first = ++cuts === 1;
      metadata.attributionReview = first ? { status: 'needs_review', reason, humanChecks,
        issues: ['model_requires_review'], history: [{ privateSourcePath: 'not-for-editor' }] }
        : { status: 'passed', reason: '文案已有片内支持', issues: [], humanChecks: [] };
      metadata.publicationReview = { status: first ? 'needs_review' : 'passed', issues: first ? ['attribution_not_passed'] : [] };
      registry.clips['3354'].reviewPending = first;
      atomicJson(f.metadataPath, metadata); atomicJson(f.registryPath, registry);
    }
    return code;
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'rebuild', 'cut', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('runs an actual inspect/edit/review/enqueue tool conversation and observes the resulting title', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: { title: '小岁解释美甲建构的发音' } }))
    .mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ title: '小岁解释美甲建构的发音', ready: true });
      return agentCall('enqueue_submission');
    });
  const f = fixture({}, complete);
  f.feedback.submit('3354', f.input('标题大意改为小岁解释美甲建构的发音')); await f.jobs.flush();
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded' });
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.clips.detail('3354').title).toBe('小岁解释美甲建构的发音');
});

it('reports a title lost during rendering to the agent, which repairs it before enqueue', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: { title: '用户想要的看点' } }))
    .mockImplementationOnce(async messages => {
      const result = JSON.parse(messages.at(-1)!.content!);
      expect(result).toMatchObject({ title: '复核模型擅改标题', requestedTitle: '用户想要的看点', ready: false });
      expect(result.issues.join('')).toContain('没有保留');
      return agentCall('revise_and_review', { plan: { title: '用户想要的看点' } });
    }).mockResolvedValueOnce(agentCall('enqueue_submission'));
  const f = fixture({}, complete), original = f.run.getMockImplementation()!;
  let cutCount = 0;
  f.run.mockImplementation(async (command, output) => {
    const code = await original(command, output);
    if (command.action === 'cut' && ++cutCount === 1) {
      const registry = readJson(f.registryPath); registry.clips['3354'].title = '复核模型擅改标题'; atomicJson(f.registryPath, registry);
    }
    return code;
  });
  f.feedback.submit('3354', f.input('标题按我的看点改')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'rebuild', 'cut', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('does not let an agent enqueue without current review or replace a direct title edit', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('enqueue_submission'))
    .mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ ok: false, error: expect.stringContaining('尚未通过') });
      return agentCall('revise_and_review', { plan: { title: '模型另拟标题' } });
    }).mockResolvedValueOnce(agentCall('enqueue_submission'));
  const f = fixture({}, complete);
  f.feedback.submit('3354', { ...f.input('按这个标题投稿'), title: '我直接填写的标题' }); await f.jobs.flush();
  expect(f.clips.detail('3354').title).toBe('我直接填写的标题');
  expect(f.run.mock.calls.filter(([command]) => command.action === 'enqueue')).toHaveLength(1);
});

it('rejects agent target overrides and stops on source changes while the agent is deciding', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('enqueue_submission', { id: '9999', publishApproved: true }))
    .mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ ok: false, error: expect.stringContaining('未知') });
      fs.writeFileSync(f.srt, 'changed source');
      return agentCall('revise_and_review', { plan: { title: '新标题' } });
    });
  const f = fixture({}, complete);
  f.feedback.submit('3354', f.input()); await f.jobs.flush();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('外部修改') });
});

it('repairs song boundaries through the fixed source CLI, then reviews before enqueue', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('repair_activity_boundaries', { reviewPrelude: true }))
    .mockResolvedValueOnce(agentCall('revise_and_review', { plan: {} }))
    .mockResolvedValueOnce(agentCall('enqueue_submission'));
  const f = fixture({}, complete), metadata = readJson(f.metadataPath);
  Object.assign(metadata, { type: 'stream_activity_submission', kind: 'songs',
    source: { mediaPath: metadata.output.mediaPath, srtPath: f.srt }, activities: [{ id: 'a', kind: 'song', start: 0, end: 2 }] });
  atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('保留两首，修复第二首混入试听的边界再投稿')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['retry-boundaries', 'automatic-review', 'enqueue']);
  expect(f.run.mock.calls[0][0]).toMatchObject({ reviewOnly: true, target: '3354' });
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--media', metadata.output.mediaPath, '--review-prelude']));
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
});

it('reads rendered copy without sending an empty coverText to human review', () => {
  const f = fixture();
  expect(f.clips.detail('3354')).toMatchObject({ title: '美甲建构', description: '讨论建构', coverText: '建构不是贱狗' });
});

it('forwards direct feedback publication acceptance to the dedicated activity CLI', async () => {
  const f = fixture({}, undefined, true), metadata = readJson(f.metadataPath);
  Object.assign(metadata, { type: 'stream_activity_submission', kind: 'songs',
    source: { mediaPath: metadata.output.mediaPath, srtPath: f.srt },
    activities: [{ id: 'activity-1', kind: 'song', name: null, start: 0, end: 2 }],
    presentation: { titleEvidence: { items: [{ activityId: 'activity-1', name: '屑屑' }] } } });
  atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['approve', '--feedback-authorized', '--note', '投']));
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('succeeded');
  expect(f.planner).not.toHaveBeenCalled();
});

it('treats a short publication request as automatic review and keeps old holds for the final checker', async () => {
  const f = fixture({ title: '看卡在垃圾桶的视频，猜拍前约好了', description: '讨论视频是否提前安排' });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(1);
  expect(f.planner.mock.calls[0][0]).toContain('不是阻止开始修改的理由');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.run.mock.calls[1][0].args).toContain('--automatic-review');
  expect(f.jobs.latest('feedback-publish', '3354')?.plan).not.toHaveProperty('reviewMode', 'human');
});

it('publishes a held keyword candidate through cut and independent review using its editorial source kind', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockImplementationOnce(async (_messages, tools) => {
      expect(tools.map(item => item.function.name)).not.toEqual(expect.arrayContaining(['repair_activity_boundaries']));
      expect(tools.map(item => item.function.name)).not.toContain('identify_song_names');
      return agentCall('inspect_clip');
    }).mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ pendingCut: true, sourceKind: 'live_speech',
        review: { preflight: { status: 'needs_review', boundaryReview: { status: 'needs_review' } } } });
      return agentCall('revise_and_review', { plan: { sourceKind: 'live_speech' } });
    }).mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ pendingCut: false, ready: true });
      return agentCall('enqueue_submission');
    });
  const f = candidateFixture({}, complete);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['cut', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toContain('--automatic-review');
  expect(f.run.mock.calls[0][0].args).not.toContain('--source-kind');
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', note: '投' });
  expect(readJson(path.join(f.root, 'data/runtime/clip_upload_queue.json')).jobs[0].clipIds).toEqual([3354]);
});

it('allows missing candidate attribution to reach existing preflight without inventing a source kind', async () => {
  const f = candidateFixture(), metadata = readJson(f.metadataPath);
  delete metadata.editorial.copyGrounding; atomicJson(f.metadataPath, metadata);
  f.run.mockImplementation(async (command, output) => {
    expect(command.action).toBe('cut'); output('Boundary recovery still needs review'); return 2;
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(1);
  expect(f.planner.mock.calls[0][0]).toContain('"clip":{"pendingCut":true}');
  expect(f.planner.mock.calls[0][0]).toContain('未找到必要起因或收尾：G2');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['cut']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed',
    output: expect.stringContaining('Boundary recovery still needs review') });
  expect(readJson(f.metadataPath).humanReview).toBeUndefined();
});

it.each([{ sourceKind: 'recount' }])('holds unsupported candidate edits %j before invoking cut', async plan => {
  const f = candidateFixture(plan);
  f.feedback.submit('3354', f.input('按意见修改后投')); await f.jobs.flush();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('归属修改') });
});

it('routes a requested pending candidate extension through replan and independent cut before enqueue', async () => {
  const f = candidateFixture({ start: 0, end: 3 });
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n建功\n\n2\n00:00:02,000 --> 00:00:03,000\n完整收尾\n');
  f.feedback.submit('3354', f.input('收尾多保留一秒再投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--replan', '--start', '0', '--end', '3']));
  expect(f.run.mock.calls[1][0].args).toContain('--automatic-review');
  expect(f.run.mock.calls.some(([command]) => command.action === 'approve-review')).toBe(false);
});

it('does not enqueue a keyword candidate when cut exits successfully but final review still holds it', async () => {
  const f = candidateFixture(), original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, output) => {
    const code = await original(command, output);
    const registry = readJson(f.registryPath);
    registry.clips['3354'].reviewPending = true;
    registry.clips['3354'].reviewIssues = ['topic_boundary_incomplete']; atomicJson(f.registryPath, registry);
    return code;
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['cut']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('topic_boundary_incomplete') });
});

it('rejects an activity-only tool called by a keyword candidate agent without running a command', async () => {
  const complete = jest.fn<ReturnType<FeedbackCompletion>, Parameters<FeedbackCompletion>>()
    .mockResolvedValueOnce(agentCall('inspect_clip'))
    .mockResolvedValueOnce(agentCall('repair_activity_boundaries', { reviewAudio: true }))
    .mockImplementationOnce(async messages => {
      expect(JSON.parse(messages.at(-1)!.content!)).toMatchObject({ ok: false, error: '此切片不支持的编辑工具' });
      return agentCall('report_blocked', { reason: '停止不适用的活动修复' });
    });
  const f = candidateFixture({}, complete);
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run).not.toHaveBeenCalled();
});

it('uses per-clip duration approval when a complete long or short event needs a copy revision', async () => {
  const f = fixture({ durationNote: '保留观看片段及完整点评，避免截掉结尾' });
  f.feedback.submit('3354', f.input('标题大意改为 看视频说你很可爱')); await f.jobs.flush();
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--allow-long', '--allow-short', '--duration-note', '保留观看片段及完整点评，避免截掉结尾']));
});

it('replans a recoverable rejected candidate using the new evidence-bound window and original ID', async () => {
  const f = fixture({ start: 1, end: 3, sourceKind: 'recount', title: '食品级是谁吃', description: '讲到食品级的问答', coverText: '食品级\n谁吃？' });
  const metadata = readJson(f.metadataPath); metadata.source = { srtPath: f.srt }; metadata.window = { start: 0, end: 2 };
  metadata.selectionRejection = { reason: 'detail_generation_failed' }; atomicJson(f.metadataPath, metadata);
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:04,000\n食品级是谁吃\n');
  f.feedback.submit('3354', f.input('投，大意是食品级是谁吃')); await f.jobs.flush();
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--replan', '--id', '3354', '--start', '1', '--end', '3']));
});

it('repairs an incomplete rejected-candidate plan once before any modification and preserves the saved intent', async () => {
  const f = fixture({ title: '食品级是谁吃', description: '转述食品级的问答', coverText: '食品级\n谁吃？' });
  const metadata = readJson(f.metadataPath); delete metadata.grounding;
  metadata.source = { srtPath: f.srt }; metadata.window = { start: 0, end: 2 };
  metadata.selectionRejection = { reason: 'detail_generation_failed' }; atomicJson(f.metadataPath, metadata);
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:04,000\n食品级是谁吃\n');
  f.planner.mockImplementationOnce(async () => {
    expect(f.run).not.toHaveBeenCalled();
    return JSON.stringify({ title: '食品级是谁吃', description: '转述食品级的问答', coverText: '食品级\n谁吃？' });
  }).mockImplementationOnce(async prompt => {
    expect(f.run).not.toHaveBeenCalled();
    expect(prompt).toContain('sourceKind'); expect(prompt).toContain('start/end');
    expect(prompt).toContain('上一份计划');
    return JSON.stringify({ sourceKind: 'recount', start: 1, end: 3 });
  });
  const input = { ...f.input('投，大意是小岁说食品级，小栞问谁吃'), title: '用户确认的标题' };
  f.feedback.submit('3354', input); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(2);
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--replan', '--source-kind', 'recount', '--start', '1', '--end', '3', '--title', input.title]));
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', note: input.note, edits: { title: input.title } });
});

it('stops an incomplete plan after the bounded repair without rendering or enqueueing', async () => {
  const f = fixture(), metadata = readJson(f.metadataPath); delete metadata.grounding;
  atomicJson(f.metadataPath, metadata);
  const input = f.input('投'); f.feedback.submit('3354', input); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(2); expect(f.run).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', note: input.note,
    output: expect.stringContaining('修改计划缺少') });
});

it('repairs an invented verbatim quote from a topic paraphrase before preparing the revision', async () => {
  const f = fixture({ description: '转述食品级的问答，小栞问“谁吃？”' });
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n然后他说谁要吃\n');
  const metadata = readJson(f.metadataPath); metadata.source = { srtPath: f.srt }; metadata.window = { start: 0, end: 2 };
  atomicJson(f.metadataPath, metadata);
  f.planner.mockResolvedValueOnce(JSON.stringify({ description: '转述食品级的问答，小栞问“谁吃？”' }))
    .mockImplementationOnce(async prompt => {
      expect(f.run).not.toHaveBeenCalled(); expect(prompt).toContain('缺少原文逐字支持');
      return JSON.stringify({ description: '转述食品级的问答，对方问谁要吃' });
    });
  const input = f.input('投，大意是小栞问谁吃');
  f.feedback.submit('3354', input); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(2);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--description', '转述食品级的问答，对方问谁要吃']));
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', note: input.note });
});

it('holds a candidate changed during the plan repair and never continues with stale evidence', async () => {
  const f = fixture(), metadata = readJson(f.metadataPath); delete metadata.grounding;
  atomicJson(f.metadataPath, metadata);
  f.planner.mockResolvedValueOnce('{}').mockImplementationOnce(async () => {
    fs.appendFileSync(f.srt, '\n新的原话'); return JSON.stringify({ sourceKind: 'playback' });
  });
  f.feedback.submit('3354', f.input('看视频，标题改为很可爱')); await f.jobs.flush();
  expect(f.run).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('已变化') });
});

it('limits multipart activity feedback to each activity context while preserving absolute source indices', () => {
  const f = fixture(), metadata = readJson(f.metadataPath);
  fs.writeFileSync(f.srt, '1\n00:00:10,000 --> 00:00:12,000\n第一首前文\n\n'
    + '2\n01:00:00,000 --> 01:00:02,000\n' + '无关聊天'.repeat(40000) + '\n\n'
    + '3\n02:00:00,000 --> 02:00:02,000\n第二首前文\n');
  metadata.type = 'stream_activity_submission'; metadata.source = { srtPath: f.srt };
  metadata.activities = [{ id: 'song-1', start: 10, end: 20 }, { id: 'song-2', start: 7200, end: 7210 }];
  atomicJson(f.metadataPath, metadata);
  const registry = readJson(f.registryPath); registry.clips['3354'].srtPath = '';
  registry.clips['3354'].start = '00:00:10'; registry.clips['3354'].duration = '02:00:00';
  atomicJson(f.registryPath, registry);
  const detail = f.clips.feedbackDetail('3354');
  expect(detail.source.subtitles).toContain('第一首前文');
  expect(detail.source.subtitles).toContain('3\n02:00:00,000');
  expect(detail.source.subtitles).not.toContain('无关聊天');
  expect(detail.evidence.titleContext.map((row: any) => row.index)).toEqual([1, 3]);
});

it('binds a reviewed song name to its source activity and restyles the existing bundle before approval', async () => {
  const f = fixture({ activityTitles: [{ activityId: 'activity-1', name: '屑屑', sourceAlias: '谢谢', segmentIndices: [1], note: '用户确认此首歌曲名称' }] });
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n我唱过谢谢吗\n');
  const metadata = readJson(f.metadataPath); metadata.type = 'stream_activity_submission'; metadata.source = { srtPath: f.srt };
  metadata.activities = [{ id: 'activity-1', kind: 'song', start: 1, end: 2 }]; atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('歌曲是 Chillchill 的屑屑')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['restyle', 'automatic-review', 'enqueue']);
  const args = f.run.mock.calls[0][0].args, inputFile = args[args.indexOf('--title-evidence') + 1];
  expect(readJson(inputFile)).toMatchObject({ items: [{ activityId: 'activity-1', name: '屑屑', segmentIndices: [1] }] });
  const detail = f.clips.feedbackDetail('3354');
  expect(() => parseFeedbackPlan(JSON.stringify({ activityTitles: [{ activityId: 'activity-2', name: '屑屑', sourceAlias: '谢谢', segmentIndices: [1], note: '别的歌' }] }), detail, '屑屑')).toThrow('本活动');
  expect(() => parseFeedbackPlan(JSON.stringify({ activityTitles: [{ activityId: 'activity-1', name: '屑屑', sourceAlias: '谢谢', segmentIndices: [2], note: '不存在原文' }] }), detail, '屑屑')).toThrow('本活动');
});

it('repairs an invalid activity name citation once before any mutation using the same source evidence', async () => {
  const item = { activityId: 'activity-1', name: '屑屑', sourceAlias: '谢谢', segmentIndices: [1], note: '用户确认歌名' };
  const f = songFixture({ activityTitles: [item] });
  f.planner.mockResolvedValueOnce(JSON.stringify({ activityTitles: [{ ...item, sourceAlias: '屑屑' }] }));
  f.feedback.submit('3354', f.input('歌曲是 Chillchill 的屑屑')); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(2);
  expect(f.planner.mock.calls[1][0]).toContain('上一份名称计划未执行');
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['restyle', 'automatic-review', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', note: '歌曲是 Chillchill 的屑屑' });
});

it('keeps an invalid second activity name plan pending without falling back to approving the old name', async () => {
  const f = songFixture({ activityTitles: [{ activityId: 'activity-1', name: '屑屑', sourceAlias: '屑屑',
    segmentIndices: [1], note: '没有原文支持' }] });
  f.feedback.submit('3354', f.input('歌曲是 Chillchill 的屑屑')); await f.jobs.flush();
  expect(f.planner).toHaveBeenCalledTimes(2); expect(f.run).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', note: '歌曲是 Chillchill 的屑屑',
    output: expect.stringContaining('活动名称需绑定本活动附近原文及用户确认') });
});

it('supplies saved activity title citations to planning but still requires the dedicated boundary review', async () => {
  const f = songFixture();
  const metadata = readJson(f.metadataPath);
  metadata.presentation = { titleEvidence: { version: 1, items: [{ activityId: 'activity-1', name: '屑屑',
    sourceAlias: '谢谢', segments: [{ index: 1, text: '我唱过谢谢吗' }], note: '用户确认歌名' }] } };
  atomicJson(f.metadataPath, metadata);
  f.planner.mockImplementationOnce(async prompt => {
    const evidence = JSON.parse(prompt.split('当前切片和证据：')[1]).evidence;
    expect(evidence.existingActivityTitles).toEqual([expect.objectContaining({ activityId: 'activity-1',
      name: '屑屑', sourceAlias: '谢谢', segmentIndices: [1] })]);
    return '{}';
  });
  f.run.mockImplementation(async (_command, output) => { output('song performance or complete boundaries are unresolved'); return 2; });
  f.feedback.submit('3354', f.input('歌曲是 Chillchill 的屑屑')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['automatic-review']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', phase: '正在核验完整投稿包',
    note: '歌曲是 Chillchill 的屑屑', output: expect.stringContaining('complete boundaries are unresolved') });
});

it('preserves the media version when review or queue status changes, but updates it for changed subtitles', () => {
  const f = fixture(), before = f.clips.detail('3354'), registry = readJson(f.registryPath);
  registry.clips['3354'].status = 'queued'; atomicJson(f.registryPath, registry);
  const queued = f.clips.detail('3354');
  expect(queued.revision).not.toBe(before.revision);
  expect(queued.mediaRevision).toBe(before.mediaRevision);
  expect(queued.sourceRevision).toBe(before.sourceRevision);
  fs.writeFileSync(f.srt, '1\n00:00:00,000 --> 00:00:02,000\n建构\n');
  expect(f.clips.detail('3354').mediaRevision).not.toBe(before.mediaRevision);
});

it('treats an explicit unchanged review as human approval and enqueues despite an old automatic-review hold', async () => {
  const f = fixture({ blockedReason: '当前录播证据窗口不完整，无法完成审核投稿。' });
  f.feedback.submit('3354', f.input('核对无误')); await f.jobs.flush();
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--review-note', '核对无误', '--cover-text', '建构不是贱狗', '--source-kind', 'live_speech']));
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', phase: '已加入投稿队列' });
});

it('keeps a failed human approval visible and does not enqueue', async () => {
  const f = fixture();
  f.run.mockImplementationOnce(async (_command, output) => { output('Original subtitle evidence changed'); return 2; });
  f.feedback.submit('3354', f.input('已核对无误，无需修改')); await f.jobs.flush();
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('Original subtitle evidence changed') });
});

it('does not approve an old video when an unchanged review has a pending subtitle revision', async () => {
  const f = fixture(), registry = readJson(f.registryPath);
  registry.clips['3354'].pendingRebuild = true; atomicJson(f.registryPath, registry);
  f.feedback.submit('3354', f.input('核对无误')); await f.jobs.flush();
  expect(f.planner).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('待制作修订') });
});

it.each(['核对无误', '已核对无误，无需修改。', '无需修改，核对无误，直接投稿', '已经核对所有内容，按现有文案制作并投稿', '所有P的原音和边界已核对，无需修改'])('recognizes a complete unchanged confirmation: %s', note => {
  expect(isUnchangedReview(note)).toBe(true);
});

it.each(['核对无误，但边界还要改', '没有核对无误', '核对无误？', '把“核对无误”改成“有问题”', '核对无误，字幕“建功”改成“建构”', '无需修改'])('does not treat a partial, quoted, or uncertain confirmation as unchanged: %s', note => {
  expect(isUnchangedReview(note)).toBe(false);
});

it('requires the registry to become ready even after a human-review command exits successfully', async () => {
  const f = fixture();
  f.run.mockImplementation(async (_command, output) => { output('review still pending'); return 0; });
  f.feedback.submit('3354', f.input('核对无误')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('复核尚未通过') });
});

it('saves the opinion before planning, applies changes, independently reviews, and enqueues once under the same ID', async () => {
  const f = fixture({ corrections: [{ from: '建功', to: '建构', cue: 1 }], title: '改后的标题' });
  let release!: () => void;
  f.planner.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(JSON.stringify({ corrections: [{ from: '建功', to: '建构', cue: 1 }] })); }));
  const input = f.input();
  const submitted = await request(f.app).post('/clips/3354/actions').set(f.headers).send(input).expect(202);
  const saved = readJson(path.join(f.root, 'jobs', `${submitted.body.id}.json`));
  expect(saved).toMatchObject({ note: input.note, revision: input.revision, status: 'running' });
  const duplicate = await request(f.app).post('/clips/3354/actions').set(f.headers).send(input).expect(202);
  expect(duplicate.body.id).toBe(submitted.body.id); expect(f.planner).toHaveBeenCalledTimes(1);
  await request(f.app).post('/clips/3354/actions').set(f.headers).send({ ...input, note: '新意见' }).expect(409);
  release(); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'correct', 'cut', 'enqueue']);
  const commands = f.run.mock.calls.map(([command]) => command);
  expect(commands[0].args).toEqual(expect.arrayContaining(['--cover-text', '建构不是贱狗', '--source-kind', 'live_speech']));
  expect(commands[2].args).toContain('--automatic-review');
  expect(commands.slice(0, 3).some(command => command.args.includes('--enqueue'))).toBe(false);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded', phase: '已加入投稿队列', note: input.note });
  const result = (await request(f.app).get('/clips/3354/feedback').set(f.headers).expect(200)).body;
  expect(result.job.id).toBe(submitted.body.id);
});

it('stops on a failed modification, saves its reason and note, and never enqueues', async () => {
  const f = fixture();
  f.run.mockImplementationOnce(async (_command, output) => { output('Missing publishing copy: coverText'); return 2; });
  f.feedback.submit('3354', f.input()); await f.jobs.flush();
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', note: f.input().note,
    output: expect.stringContaining('Missing publishing copy: coverText') });
  const restored = new AdminJobs(path.join(f.root, 'jobs'), f.run);
  expect(restored.latest('feedback-publish', '3354')?.note).toBe(f.input().note);
});

it('holds a finished render whose review still failed instead of treating exit code zero as approval', async () => {
  const f = fixture();
  f.run.mockImplementation(async (_command, output) => { output('needs_review'); return 0; });
  f.feedback.submit('3354', f.input()); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['rebuild', 'cut']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', output: expect.stringContaining('复核尚未通过') });
});

it('refuses unauthorized, stale, published and excluded requests without planning or changing state', () => {
  const f = fixture();
  expect(() => f.feedback.submit('3354', { ...f.input(), publishApproved: false })).toThrow('授权');
  expect(() => f.feedback.submit('3354', { ...f.input(), revision: 'stale' })).toThrow('已变化');
  const reg = readJson(f.registryPath); reg.clips['3354'].status = 'uploaded'; atomicJson(f.registryPath, reg);
  expect(() => f.feedback.submit('3354', f.input())).toThrow('已投稿');
  reg.clips['3354'].status = 'review'; reg.clips['3354'].editorialExclusion = { reason: 'excluded' }; atomicJson(f.registryPath, reg);
  expect(() => f.feedback.submit('3354', f.input())).toThrow('已排除');
  expect(f.planner).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
});

it('detects source changes during planning and holds unsupported feedback with the original opinion intact', async () => {
  const f = fixture();
  f.planner.mockImplementationOnce(async () => { fs.appendFileSync(f.srt, '\n新的字'); return '{}'; });
  const note = f.input().note; f.feedback.submit('3354', f.input()); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', note, output: expect.stringContaining('已变化') });
  expect(f.run).not.toHaveBeenCalled();
  f.planner.mockResolvedValueOnce(JSON.stringify({ blockedReason: '需要原音确认，不能猜字' }));
  f.feedback.submit('3354', f.input('这几个字听不清')); await f.jobs.flush();
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'failed', note: '这几个字听不清', output: expect.stringContaining('需要原音确认') });
  expect(f.run).not.toHaveBeenCalled();
});

it('rejects model-supplied commands and unconfirmed subtitle substitutions', () => {
  const f = fixture(), detail = f.clips.detail('3354');
  expect(() => parseFeedbackPlan('{"command":"upload everything"}', detail, '核对完毕')).toThrow('不支持');
  expect(() => parseFeedbackPlan('{"corrections":[{"from":"建功","to":"建构"}]}', detail, '字可能不对')).toThrow('明确确认');
});

it('keeps full bundles on their dedicated review path and stops if they do not become review-ready', async () => {
  const f = fixture();
  const metadata = readJson(f.metadataPath); metadata.type = 'stream_activity_submission'; atomicJson(f.metadataPath, metadata);
  f.run.mockImplementation(async (_command, output) => { output('needs_review'); return 0; });
  f.feedback.submit('3354', f.input('所有P的原音和边界已核对，无需修改')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review']);
  expect(f.run.mock.calls[0][0].args[0]).toBe('src/scripts/stream_activity_clips.js');
  expect(f.jobs.latest('feedback-publish', '3354')?.status).toBe('failed');
});

it('applies a single viewing alias without sending the full recording to the planner', async () => {
  const f = fixture({}, undefined, true);
  const metadata = readJson(f.metadataPath);
  Object.assign(metadata, { type: 'stream_activity_submission', kind: 'watch', source: { srtPath: f.srt },
    activities: [{ id: 'movie', kind: 'watch', name: '我，机器人', start: 0, end: 2 }] });
  atomicJson(f.metadataPath, metadata);
  f.feedback.submit('3354', f.input('化名就叫《机械迷城欢乐观影》')); await f.jobs.flush();
  expect(f.planner).not.toHaveBeenCalled();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['restyle', 'approve-review', 'enqueue']);
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--public-name', '机械迷城欢乐观影']));
  expect(f.run.mock.calls[1][0].args).toContain('--feedback-authorized');
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded' });
});

it('persists direct copy edits before planning and gives them precedence over model suggestions', async () => {
  const f = fixture({ title: '模型建议', sourceKind: 'audience' });
  f.feedback.submit('3354', { ...f.input(), title: '用户标题', sourceKind: 'playback' }); await f.jobs.flush();
  expect(f.run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--title', '用户标题', '--source-kind', 'playback']));
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ edits: { title: '用户标题', sourceKind: 'playback' }, plan: { title: '用户标题', sourceKind: 'playback' } });
});

it('restores an interrupted operation with its opinion and never replays publication automatically', () => {
  const f = fixture(), jobFile = path.join(f.root, 'jobs', '00000000-0000-0000-0000-000000000001.json');
  atomicJson(jobFile, { id: '00000000-0000-0000-0000-000000000001', action: 'feedback-publish', target: '3354', note: '已确认原词，待制作',
    status: 'running', createdAt: '2026-10-13T00:00:00Z', updatedAt: '2026-10-13T00:00:01Z', output: '', phase: '正在制作' });
  const restored = new AdminJobs(path.join(f.root, 'jobs'), f.run);
  expect(restored.latest('feedback-publish', '3354')).toMatchObject({ status: 'interrupted', note: '已确认原词，待制作' });
  expect(f.run).not.toHaveBeenCalled();
});

it('protects active uploads even when they are older than the queue page display limit', () => {
  const f = fixture();
  atomicJson(path.join(f.root, 'data/runtime/clip_upload_queue.json'), { jobs: [
    { id: 'old-active', status: 'running', clipIds: [3354] },
    ...Array.from({ length: 205 }, (_, index) => ({ id: `done-${index}`, status: 'done', clipIds: [index + 1] }))
  ] });
  expect(f.clips.queues().uploads.some((job: any) => job.id === 'old-active')).toBe(false);
  expect(() => f.feedback.submit('3354', f.input())).toThrow('已在投稿队列');
  expect(f.planner).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
});

it('allows a manual feedback retry after the upload worker reaches its terminal retry limit', async () => {
  const f = fixture({}, undefined, true);
  atomicJson(path.join(f.root, 'data/runtime/clip_upload_queue.json'), {
    jobs: [{ id: 'blocked-upload', status: 'blocked', clipIds: [3354], error: 'automatic retry limit reached' }]
  });
  f.feedback.submit('3354', f.input('投')); await f.jobs.flush();
  expect(f.run.mock.calls.map(([command]) => command.action)).toEqual(['approve-review', 'enqueue']);
  expect(f.jobs.latest('feedback-publish', '3354')).toMatchObject({ status: 'succeeded' });
});
