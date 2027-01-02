import express, { ErrorRequestHandler, Express } from 'express';
import * as fs from 'fs';
import { timingSafeEqual } from 'crypto';
import { AdminConfigStore } from './AdminConfigStore';
import { describeDelivery, readDelivery } from './AdminPrecisionDelivery';
import { AdminClipStore, AssetKind } from './AdminClipStore';
import { linkPrecisionEdit } from './AdminPrecisionLinks';
import type { PrecisionHandoff } from '../../core/admin/contracts';
import { AdminJobs } from './AdminJobs';
import { AdminError, readJson } from './AdminFiles';
import { clipCommand, queueCommand, manualCommand, bundleCommand, suiButtonCommand } from './AdminCommandPolicy';
import { initialReminderState, validateReminderState } from '../live-vote/reminders/ReminderPolicy';
import { ReminderCommandInbox } from '../live-vote/reminders/ReminderCommands';
import { AdminQueries } from '../live-vote/question-lab/AdminQueries';
import { LabBusy } from '../live-vote/question-lab/LabGate';
import { activityRepairCommand, workflowCommand, workflowInputs } from './AdminWorkflowPolicy';
import { AdminSourceMedia } from './AdminSourceMedia';
import { AdminFeedback } from './AdminFeedback';
import { AdminCoverPreview } from './AdminCoverPreview';
import { coverSelection } from '../../core/admin/cover';
import { AdminTitles } from './AdminTitles';
import { AdminBilibiliLogin } from './AdminBilibiliLogin';
import { AdminCommentReplies } from './AdminCommentReplies';
import { AdminCommentFeedback } from './AdminCommentFeedback';
import { AdminQQRecords } from './AdminQQRecords';
import { AdminQQChat } from './AdminQQChat';
import { AdminCampaignCandidates } from './AdminCampaignCandidates';
import { AdminCampaignFeedback } from './AdminCampaignFeedback';
import { AdminAsrStatus } from './AdminAsrStatus';
import { AdminClipProgress } from './AdminClipProgress';
import { AdminQQKnowledge } from './AdminQQKnowledge';
import { AdminAIVideoQueue } from './AdminAIVideoQueue';
import { AdminSuiButton } from './AdminSuiButton';
import { AdminSuiButtonCatalog } from './AdminSuiButtonCatalog';

export interface AdminAdapters {
  aiUsage?: () => import("./AIUsageReport").AIUsageReport;
  configs: AdminConfigStore;
  clips: AdminClipStore;
  jobs: AdminJobs;
  queries?: AdminQueries;
  sourceMedia?: AdminSourceMedia;
  feedback?: AdminFeedback;
  covers?: AdminCoverPreview;
  titles?: AdminTitles;
  qwen?: import('./AdminQwenCheck').AdminQwenCheck;
  bilibiliLogin?: AdminBilibiliLogin;
  commentReplies?: AdminCommentReplies;
  commentFeedback?: AdminCommentFeedback;
  qqRecords?: AdminQQRecords;
  qqChat?: AdminQQChat;
  qqKnowledge?: AdminQQKnowledge;
  campaignCandidates?: AdminCampaignCandidates;
  campaignFeedback?: AdminCampaignFeedback;
  asr?: AdminAsrStatus;
  clipProgress?: AdminClipProgress;
  aiVideoQueue?: AdminAIVideoQueue;
  suiButtons?: AdminSuiButton;
  suiButtonCatalog?: AdminSuiButtonCatalog;
}
export function createAdminServer(adapters: AdminAdapters, token: string): Express {
  if (token.length < 32) throw new Error('管理服务需要至少 32 字符的访问令牌');
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const supplied = Buffer.from(req.headers.authorization?.replace(/^Bearer /u, '') || ''), expected = Buffer.from(token);
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '') ||
      supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.status(403).json({ error: '管理服务访问被拒绝' }); return; }
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ai-usage', (_req, res) => {
    if (!adapters.aiUsage) throw new AdminError('AI 用量统计未配置', 503);
    res.json(adapters.aiUsage());
  });
  app.get('/queues/ai-video', (req, res) => {
    if (!adapters.aiVideoQueue) throw new AdminError('AI 视频队列未配置', 503);
    res.json(adapters.aiVideoQueue.view(req.query));
  });
  app.get('/queues/ai-video/:key/media', (req, res) => {
    if (!adapters.aiVideoQueue) throw new AdminError('AI 视频队列未配置', 503);
    res.type('mp4').sendFile(adapters.aiVideoQueue.media(req.params.key));
  });
  const candidates = () => { if (!adapters.campaignCandidates) throw new AdminError('活动候选未配置', 503); return adapters.campaignCandidates; };
  app.get('/source-assets/:key', (req, res) => {
    if (!adapters.sourceMedia) throw new AdminError('原片预览未配置', 503);
    const file = adapters.sourceMedia.resolveAsset(req.params.key);
    if (!file) throw new AdminError('原片缓存已失效，请重新定位', 404);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(file);
  });
  app.get('/campaign-candidates', (req, res) => res.json(candidates().list({
    room: String(req.query.room || ''), session: String(req.query.session || ''), search: String(req.query.search || ''), page: String(req.query.page || '1'), sort: String(req.query.sort || ''), view: String(req.query.view || '')
  })));
  app.get('/campaign-candidates/:id', (req, res) => res.json(candidates().detail(req.params.id)));
  const campaignFeedback = () => { if (!adapters.campaignFeedback) throw new AdminError('活动候选投稿未配置', 503); return adapters.campaignFeedback; };
  app.get('/campaign-candidates/:id/feedback', (req, res) => res.json(campaignFeedback().view(req.params.id)));
  app.post('/campaign-candidates/:id/actions', (req, res) => res.status(202).json(campaignFeedback().submit(req.params.id, req.body)));
  app.get('/peer-coverage/history', (req, res) => res.json(adapters.clips.peerCoverageHistory(Number(req.query.limit) || 80)));
  const candidatePlayback = async (id: string, forceRemux = false) => {
    const source = candidates().source(id);
    if (!adapters.sourceMedia) throw new AdminError('原片预览未配置', 503);
    return adapters.sourceMedia.prepare(source.file, source.window, { forceRemux });
  };
  app.get('/campaign-candidates/:id/source-playback', async (req, res) => {
    const playback = await candidatePlayback(req.params.id, req.query.remux === '1');
    res.json({ origin: playback.origin, start: playback.start, end: playback.end, direct: playback.direct, format: playback.format, sourceKey: playback.sourceKey, assetKey: playback.assetKey });
  });
  app.get('/campaign-candidates/:id/assets/source-preview', async (req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile((await candidatePlayback(req.params.id, req.query.remux === '1')).file);
  });
  app.get('/comment-replies', (req, res) => {
    if (!adapters.commentReplies) throw new AdminError('评论记录未配置', 503);
    res.json(adapters.commentReplies.view(req.query));
  });
  app.get('/comment-feedback', (req, res) => {
    if (!adapters.commentFeedback) throw new AdminError('视频反馈未配置', 503);
    res.json(adapters.commentFeedback.view(req.query));
  });
  app.get('/qq-records', (req, res) => {
    if (!adapters.qqRecords) throw new AdminError('QQ 记录未配置', 503);
    res.json(adapters.qqRecords.view(req.query));
  });
  app.get('/qq-records/:appId/:date/:id/image', (req, res) => {
    if (!adapters.qqRecords) throw new AdminError('QQ 记录未配置', 503);
    const image = adapters.qqRecords.image(req.params.appId, req.params.date, req.params.id);
    res.type(image.subarray(0, 3).toString('ascii') === 'GIF' ? 'gif' : 'png').send(image);
  });
  app.get('/qq-chat', (req, res) => {
    if (!adapters.qqChat) throw new AdminError('QQ 群聊归档未配置', 503);
    res.json(adapters.qqChat.view(req.query));
  });
  app.delete('/qq-chat', (req, res) => {
    if (!adapters.qqChat) throw new AdminError('QQ 群聊归档未配置', 503);
    res.json(adapters.qqChat.deleteBefore(req.query.before));
  });
  app.get('/qq-knowledge', (req, res) => {
    if (!adapters.qqKnowledge) throw new AdminError('QQ 知识库未配置', 503);
    res.json(adapters.qqKnowledge.list(req.query));
  });
  app.get('/qq-knowledge/:id', (req, res) => {
    if (!adapters.qqKnowledge) throw new AdminError('QQ 知识库未配置', 503);
    res.json(adapters.qqKnowledge.get(req.params.id));
  });
  app.put('/qq-knowledge/:id', (req, res) => {
    if (!adapters.qqKnowledge) throw new AdminError('QQ 知识库未配置', 503);
    res.json(adapters.qqKnowledge.save(req.params.id, req.body));
  });
  app.delete('/qq-knowledge/:id', (req, res) => {
    if (!adapters.qqKnowledge) throw new AdminError('QQ 知识库未配置', 503);
    res.json(adapters.qqKnowledge.remove(req.params.id));
  });
  app.route('/bilibili/login').get(loginRoute).post(loginRoute);
  async function loginRoute(req: express.Request, res: express.Response) {
    if (!adapters.bilibiliLogin) throw new AdminError('登录恢复未配置', 503);
    if (Buffer.byteLength(JSON.stringify(req.body || {})) > 65536) throw new AdminError('登录信息过长', 413);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25000);
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', disconnect);
    try {
      const result = req.method === 'GET' ? await adapters.bilibiliLogin.status(controller.signal)
        : await adapters.bilibiliLogin.save(req.body, controller.signal);
      if (!res.destroyed) res.json(result);
    } catch (error) {
      if (!res.destroyed) {
        if (controller.signal.aborted) res.status(504).json({ error: '登录检查超时，请重新检查状态后再操作' });
        else throw error;
      }
    } finally { clearTimeout(timer); res.off('close', disconnect); }
  }
  app.get('/questions/rooms', async (_req, res) => {
    try { res.json({ rooms: await adapters.queries?.rooms() || [] }); }
    catch { res.status(503).json({ error: '录播问答未配置或配置无效，请检查直播机器人配置' }); }
  });
  app.post('/questions/:mode', async (req, res) => {
    const mode = req.params.mode;
    if (!['ask', 'search'].includes(mode) || !adapters.queries) { res.status(404).json({ error: '问答入口不存在' }); return; }
    if (Buffer.byteLength(JSON.stringify(req.body)) > 8192) { res.status(400).json({ error: '问题内容过长' }); return; }
    const controller = new AbortController(), started = Date.now();
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', disconnect);
    try { res.json({ result: await adapters.queries.query(mode as 'ask' | 'search', req.body, controller.signal), elapsedMs: Date.now() - started }); }
    catch (error) {
      if (!res.destroyed) res.status(error instanceof LabBusy ? 429 : 400).json({ error: error instanceof LabBusy ? '另一个问题正在查询，请稍后再试' : '查询失败，请检查问题、房间和检索条件，或稍后重试' });
    } finally { res.off('close', disconnect); }
  });
  app.get('/configs', (_req, res) => res.json({ names: adapters.configs.list() }));
  app.get('/configs/:name', (req, res) => res.json(adapters.configs.get(req.params.name)));
  app.put('/configs/:name', (req, res) => res.json(adapters.configs.save(req.params.name, req.body.revision, req.body.value)));
  app.get('/clips', (req, res) => {
    const precision = String(req.query.precision || '');
    if (!['', 'marked', 'unmarked', 'preview'].includes(precision)) throw new AdminError('精切筛选无效');
    res.json(adapters.clips.list({ search: String(req.query.search || ''), status: String(req.query.status || ''),
      room: String(req.query.room || ''), page: String(req.query.page || '1'), feedbackStatus: String(req.query.feedbackStatus || ''), precision },
    id => adapters.jobs.feedbackStatus(id)));
  });
  const review = (id: string, part = 1) => adapters.clips.detail(id, part, { busy: adapters.jobs.hasActiveClipJob(id) });
  app.get('/clips/:id', (req, res) => res.json(describeDelivery(adapters.clips, adapters.jobs, review(req.params.id, Number(req.query.part || 1)))));
  app.put('/clips/:id/precision-mark', (req, res) => {
    const { id } = req.params;
    res.json(adapters.clips.precision.save(id, req.body, () => review(id)));
  });
  // CLI reads the complete list, then rechecks each ID. Only the marking PUT is exposed via Next.
  app.get('/precision-marks', (_req, res) => res.json({ items: adapters.clips.precision.index().snapshot }));
  app.post('/precision-links', (req, res) => {
    res.json(linkPrecisionEdit(adapters.clips.precision, adapters.clips.records(), req.body, clip => adapters.clips.metadata(clip)));
  });
  app.get('/clips/:id/precision-mark', (req, res) => {
    const detail = review(req.params.id);
    const item: PrecisionHandoff = { id: detail.clip.id, title: (detail.precision?.sourceWindow && detail.clip.reviewTitle) || detail.clip.title,
      ...detail.precision!, uploadAuthorized: false };
    res.json(item);
  });
  app.post('/clips/:id/precision-mark/complete', (req, res) => {
    const { id } = req.params;
    adapters.clips.precision.complete(id, req.body, () => review(id), file => adapters.clips.checkPrecisionPreview(id, file));
    res.json({ id: Number(id), completed: true, uploadAuthorized: false });
  });
  app.put('/clips/:id/song-review', (req, res) => {
    adapters.clips.updateSongReview(req.params.id, req.body);
    res.json({ saved: true });
  });
  const suiButtons = () => { if (!adapters.suiButtons) throw new AdminError('岁己按钮队列未配置', 503); return adapters.suiButtons; };
  const suiButtonCatalog = () => { if (!adapters.suiButtonCatalog) throw new AdminError('按钮网站仓库未配置', 503); return adapters.suiButtonCatalog; };
  app.get('/sui-buttons', (_req, res) => res.json(suiButtons().list()));
  app.post('/sui-buttons', (req, res) => res.status(201).json({ task: suiButtons().add(req.body) }));
  app.get('/sui-buttons/catalog', (_req, res) => res.json(suiButtonCatalog().view()));
  app.get('/sui-buttons/catalog/asset', (req, res) => res.sendFile(suiButtonCatalog().asset(req.query.path)));
  app.get('/sui-buttons/catalog/waveform', (req, res) => res.sendFile(suiButtonCatalog().waveform(req.query.path)));
  app.post('/sui-buttons/catalog/actions', (req, res) => {
    const action = String(req.body?.action || '');
    if (action === 'add-group') { res.json(suiButtonCatalog().addGroup(req.body)); return; }
    if (action === 'remove-group') { res.json(suiButtonCatalog().removeGroup(req.body?.category)); return; }
    if (action === 'remove-voice') { res.json(suiButtonCatalog().removeVoice(req.body?.category, req.body?.name)); return; }
    if (action === 'publish') { res.status(202).json(suiButtonCatalog().publish(req.body?.message)); return; }
    throw new AdminError('按钮网站管理操作无效');
  });
  app.get('/sui-buttons/:id', (req, res) => res.json(suiButtons().detail(req.params.id)));
  app.get('/sui-buttons/:id/assets/:kind', (req, res) => {
    if (!['source', 'audio', 'output'].includes(req.params.kind)) throw new AdminError('按钮素材类型无效', 404);
    res.sendFile(suiButtons().asset(req.params.id, req.params.kind as 'source' | 'audio' | 'output'));
  });
  app.post('/sui-buttons/:id/actions', (req, res) => {
    const id = req.params.id, action = req.body?.action;
    if (action === 'prepare-source') {
      const command = suiButtonCommand(id, { action: 'prepare-sui-button' });
      res.status(202).json(adapters.jobs.submit(command, () => { suiButtons().detail(id); })); return;
    }
    if (action === 'approve-source') {
      suiButtons().updateSourceReview(id, req.body);
      const command = suiButtonCommand(id, { ...req.body, action: 'cut-sui-button' });
      res.status(202).json(adapters.jobs.submit(command, () => { suiButtons().detail(id); })); return;
    }
    if (action === 'approve-audio') {
      suiButtons().assertRevision(id, req.body?.revision);
      const command = suiButtonCommand(id, { ...req.body, action: 'approve-sui-button' });
      res.status(202).json(adapters.jobs.submit(command, () => { suiButtons().assertRevision(id, req.body?.revision); })); return;
    }
    if (action === 'reject') { suiButtons().assertRevision(id, req.body?.revision); res.json({ task: suiButtons().reject(id, req.body.note) }); return; }
    throw new AdminError('按钮任务操作无效');
  });
  const qwen = () => { if (!adapters.qwen) throw new AdminError('本地校对未配置', 503); return adapters.qwen; };
  app.get('/clips/:id/qwen-check', (req, res) => res.json(qwen().view(req.params.id)));
  app.post('/clips/:id/qwen-check', (req, res) => res.status(202).json(qwen().start(req.params.id, req.body?.revision)));
  const titles = () => { if (!adapters.titles) throw new AdminError('标题候选未配置', 503); return adapters.titles; };
  app.get('/title-stats', (_req, res) => res.json(titles().stats()));
  app.get('/clips/:id/titles', (req, res) => res.json(titles().view(req.params.id)));
  app.post('/clips/:id/titles/generate', (req, res) => res.status(202).json(titles().start(req.params.id, req.body)));
  app.post('/clips/:id/titles/selection', (req, res) => res.json(titles().select(req.params.id, req.body)));
  app.post('/clips/:id/titles/exposure', (req, res) => res.json(titles().expose(req.params.id, req.body)));
  app.post('/clips/:id/cover-preview', async (req, res) => {
    let selection;
    try { selection = coverSelection(req.body.selection); } catch (error) { throw new AdminError((error as Error).message); }
    if (adapters.clips.detail(req.params.id).revision !== req.body.revision) throw new AdminError('视频已变化，请刷新后再编辑封面', 409);
    const file = adapters.clips.asset(req.params.id, 'media', selection.part);
    if (!file) throw new AdminError('请先制作成片再选择封面', 404);
    if (!adapters.covers) throw new AdminError('封面预览未配置', 503);
    const image = await adapters.covers.render(file, selection);
    if (adapters.clips.detail(req.params.id).revision !== req.body.revision) throw new AdminError('视频已变化，请刷新后再编辑封面', 409);
    res.type('image/jpeg').send(image);
  });
  const sourcePlayback = async (id: string, forceRemux = false) => {
    const clip = adapters.clips.record(id), metadata = adapters.clips.metadata(clip);
    const file = adapters.clips.asset(id, 'source'), window = adapters.clips.sourceWindow(clip, metadata);
    if (!file || !window) throw new AdminError('原片或候选时间不存在', 404);
    if (!adapters.sourceMedia) throw new AdminError('原片预览未配置', 503);
    return adapters.sourceMedia.prepare(file, window, { forceRemux });
  };
  app.get('/clips/:id/source-playback', async (req, res) => {
    const playback = await sourcePlayback(req.params.id, req.query.remux === '1');
    res.json({ origin: playback.origin, start: playback.start, end: playback.end, direct: playback.direct, format: playback.format, sourceKey: playback.sourceKey, assetKey: playback.assetKey });
  });
  app.post('/clips/:id/actions', (req, res) => {
    const id = req.params.id, revision = req.body.revision;
    if (req.body.action === 'cancel-feedback') {
      adapters.clips.record(id);
      res.json(adapters.jobs.cancelFeedback(id, req.body.jobId)); return;
    }
    if (req.body.action === 'cancel-upload') {
      adapters.clips.record(id);
      res.status(202).json(adapters.jobs.submit(clipCommand(id, req.body))); return;
    }
    if (req.body.action === 'precision-publish') {
      if (!adapters.feedback) throw new AdminError('精切投稿流程未配置', 503);
      res.status(202).json(adapters.feedback.publishPrecision(id, req.body)); return;
    }
    adapters.clips.precision.assertAllowed(id, req.body);
    const prepared = adapters.titles?.prepare(id, req.body);
    req.body = prepared?.body || { ...req.body, titleChoice: undefined };
    if (req.body.action === 'feedback-publish') {
      if (!adapters.feedback) throw new AdminError('修改投稿流程未配置', 503);
      res.status(202).json(adapters.feedback.submit(id, req.body)); return;
    }
    const validate = () => { if (adapters.clips.detail(id).revision !== revision) throw new AdminError('视频或审核内容已变化，请刷新后再操作', 409); };
    validate();
    const detail = adapters.clips.detail(id);
    if (req.body.action === 'precision' && detail.category === 'clip') {
      if (!adapters.feedback) throw new AdminError('精切前同题核查流程未配置', 503);
      res.status(202).json(adapters.feedback.submitPrecision(id, req.body)); return;
    }
    if (req.body.action === 'peer-coverage') {
      if (detail.category !== 'clip') throw new AdminError('只有普通切片支持手工同题核查', 400);
      if (['uploaded', 'queued', 'uploading', 'processing', 'cancelling', 'excluded', 'cancelled'].includes(detail.clip.status)) {
        throw new AdminError('已投稿或正在投稿的视频不能手工触发同题核查', 409);
      }
    }
    const metadata = adapters.clips.metadata(adapters.clips.record(id));
    const input = detail.category === 'activity' && ['retry-boundaries', 'repair-timing'].includes(req.body.action)
      ? { ...req.body, mediaPath: metadata.source?.mediaPath, srtPath: metadata.source?.srtPath, xmlPath: metadata.source?.xmlPath, kind: metadata.kind } : req.body;
    for (const [key, extensions] of workflowInputs) if (input[key]) adapters.clips.checkedInput(input[key], extensions);
    if (input.action === 'cover') {
      if (detail.uploadJob || ['queued', 'uploading', 'cancelling', 'uploaded', 'excluded', 'cancelled'].includes(detail.clip.status) || detail.pendingRebuild || detail.clip.pendingCut) throw new AdminError('请在成片制作完成且未入队时修改封面', 409);
      const command = clipCommand(id, input);
      if (!adapters.clips.asset(id, 'media', input.selection.part)) throw new AdminError('成片不存在', 404);
      res.status(202).json(adapters.jobs.submit(command, validate)); return;
    }
    const command = detail.category === 'clip' ? clipCommand(id, input)
      : ['retry-boundaries', 'repair-timing'].includes(input.action) && detail.category === 'activity' ? activityRepairCommand(id, input)
      : bundleCommand(id, input, detail.category, adapters.clips.checkedInput(adapters.clips.record(id).metadataPath, ['.json']));
    res.status(202).json(adapters.jobs.submit(command, validate, prepared?.decision));
  });
  app.get('/clips/:id/feedback', (req, res) => {
    adapters.clips.record(req.params.id);
    res.json({ job: adapters.jobs.latest('feedback-publish', req.params.id) || null });
  });
  app.get('/clips/:id/assets/:kind', async (req, res) => {
    const kind = req.params.kind as AssetKind;
    if (req.params.kind === 'precision-cover') {
      const { delivery, cover } = readDelivery(adapters.clips, review(req.params.id));
      if (req.query.v !== delivery.stamp) throw new AdminError('精切封面已变化，请刷新', 409);
      res.sendFile(cover); return;
    }
    if (req.params.kind === 'precision-preview') {
      adapters.clips.record(req.params.id);
      res.sendFile(adapters.clips.precision.previewFile(req.params.id, req.query.v, adapters.clips.checkedInput.bind(adapters.clips)));
      return;
    }
    if (req.params.kind === 'source-preview') {
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.sendFile((await sourcePlayback(req.params.id, req.query.remux === '1')).file); return;
    }
    if (!['media', 'preview', 'cover', 'subtitles', 'preview-subtitles', 'media-subtitles'].includes(kind)) throw new AdminError('素材类型不存在', 404);
    const file = adapters.clips.asset(req.params.id, kind, Number(req.query.part || 1));
    if (!file) throw new AdminError('素材不存在', 404);
    if (kind.includes('subtitles')) {
      // SRT remains evidence; the web adapter converts only the display format to VTT.
      res.type('text/plain').send(fs.readFileSync(file, 'utf8')); return;
    }
    res.sendFile(file); // Express supports byte-range playback and avoids buffering recordings.
  });
  app.get('/jobs', (_req, res) => res.json({ jobs: adapters.jobs.list() }));
  app.post('/workflows/actions', (req, res) => {
    const command = workflowCommand(req.body);
    const validate = () => { for (const [key, extensions] of workflowInputs) if (req.body[key]) adapters.clips.checkedInput(req.body[key], extensions); };
    validate();
    res.status(202).json(adapters.jobs.submit(command, validate));
  });
  app.get('/manual/:id', (req, res) => res.json(adapters.clips.manualDetail(req.params.id)));
  app.get('/manual/:id/assets/:kind', (req, res) => {
    if (!['media', 'cover'].includes(req.params.kind)) throw new AdminError('素材类型无效', 404);
    const file = adapters.clips.manualAsset(req.params.id, req.params.kind);
    if (!file) throw new AdminError('素材不存在', 404);
    res.sendFile(file);
  });
  app.post('/manual/actions', (req, res) => {
    const command = manualCommand(req.body);
    if (command.action === 'add-manual') {
      adapters.clips.checkedInput(req.body.mediaPath, ['.flv', '.mp4', '.mkv', '.ts', '.webm']);
      adapters.clips.checkedInput(req.body.srtPath, ['.srt']);
    }
    const validate = () => { if (command.action === 'add-manual') {
      adapters.clips.checkedInput(req.body.mediaPath, ['.flv', '.mp4', '.mkv', '.ts', '.webm']);
      adapters.clips.checkedInput(req.body.srtPath, ['.srt']);
    } };
    res.status(202).json(adapters.jobs.submit(command, validate));
  });
  app.get('/queues', (_req, res) => res.json(adapters.clips.queues()));
  app.get('/queues/status', (_req, res) => res.json(adapters.clips.uploadStatus()));
  app.get('/queues/clips', (_req, res) => {
    if (!adapters.clipProgress) throw new AdminError('自动切片进度尚未配置', 503);
    res.json(adapters.clipProgress.status());
  });
  app.post('/queues/clips/:id/retry', (req, res) => {
    if (!adapters.clipProgress) throw new AdminError('自动切片进度尚未配置', 503);
    res.status(202).json(adapters.clipProgress.retry(req.params.id));
  });
  app.get('/queues/clips/:id/videos/:index/:key/media', (req, res) => {
    if (!adapters.clipProgress) throw new AdminError('自动切片进度尚未配置', 503);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(adapters.clipProgress.media(req.params.id, req.params.index, req.params.key));
  });
  app.get('/queues/asr', (_req, res) => {
    if (!adapters.asr) throw new AdminError('字幕队列尚未配置', 503);
    res.json(adapters.asr.status());
  });
  app.get('/queues/asr/history', (req, res) => {
    if (!adapters.asr) throw new AdminError('字幕历史尚未配置', 503);
    res.json(adapters.asr.history(req.query.page, req.query.pageSize, { streamer: req.query.streamer, date: req.query.date }));
  });
  app.post('/queues/actions', (req, res) => {
    if (req.body.action === 'cancel-upload') adapters.clips.uploadJob(req.body.id);
    else if (!adapters.clips.queues().manual.some((job: any) => job.id === req.body.id)) throw new AdminError('队列任务不存在', 404);
    const validate = req.body.action === 'approve-manual' ? () => {
      if (adapters.clips.manualDetail(req.body.id).revision !== req.body.revision) throw new AdminError('手工视频已变化，请重新审核', 409);
    } : () => {};
    validate();
    res.status(202).json(adapters.jobs.submit(queueCommand(req.body), validate));
  });
  app.get('/reminders', (_req, res) => {
    const config = adapters.configs.rawVote(), policy = config.reminders;
    if (!policy) { res.json({ configured: false, runningEnabled: false, pending: [] }); return; }
    const state = readJson(policy.statePath, initialReminderState());
    validateReminderState(state, config.maxMessageChars || 40);
    res.json({ configured: true, runningEnabled: !!policy.enabled, roomId: policy.roomId, policy, state,
      pending: new ReminderCommandInbox(policy.statePath).list().map(command => ({ id: command.id, createdAt: command.createdAt, action: command.edit.action })),
      results: new ReminderCommandInbox(policy.statePath).results() });
  });
  app.post('/reminders', (req, res) => {
    const config = adapters.configs.rawVote();
    if (!config.reminders?.enabled) throw new AdminError('请先配置并启用直播提醒');
    let command;
    try { command = new ReminderCommandInbox(config.reminders.statePath).enqueue(req.body, config.maxMessageChars || 40); }
    catch (error) { throw new AdminError(error instanceof Error ? error.message : '提醒修改无效'); }
    res.status(202).json({ id: command.id, status: 'pending', message: '管理指令已保存，等待直播机器人接收' });
  });
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    void _next;
    const status = error instanceof AdminError ? error.status : error.type === 'entity.parse.failed' ? 400 : 500;
    if (status === 500 && !(error instanceof AdminError)) {
      const route = _req.route?.path;
      const quota = /SAFE_DELETE_BULK_CONFIRM_REQUIRED/u.test(String(error?.message));
      const code = quota ? 'SAFE_DELETE_BULK_CONFIRM_REQUIRED' : /^[A-Z_]{2,48}$/u.test(error?.code) ? error.code : 'UNKNOWN';
      const frame = String(error?.stack).match(/(?:^|[\\/])([\w.-]+\.[jt]s:\d+:\d+)/mu)?.[1];
      console.error('[admin] request failed', _req.method, route, String(_req.params?.id ?? _req.path.split('/')[2]).match(/^\d+$/u)?.[0], code, frame);
      if (quota || String(route).endsWith('/source-playback')) {
        res.status(500).json({ error: quota ? '管理服务清理文件受限，请从生产终端重新注册管理服务' : '原片预览准备失败，请检查原片和缓存目录权限' });
        return;
      }
    }
    res.status(status).json({ error: error instanceof AdminError ? error.message : status === 400 ? '请求 JSON 无效' : '管理操作失败，请检查服务日志' });
  };
  app.use(errorHandler);
  return app;
}
