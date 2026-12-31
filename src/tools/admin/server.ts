import { readAIUsage } from '../../services/admin/AIUsageReport';
import * as pricing from '../../workflows/ai/usagePricing';
import { readTitlePairs } from '../../workflows/clipping/titleMemoryRuntime';
import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'crypto';
import { getProjectRoot } from '../../core/config/ProjectPaths';
import { AdminConfigStore } from '../../services/admin/AdminConfigStore';
import { AdminClipStore } from '../../services/admin/AdminClipStore';
import { AdminJobs, createCommandRunner } from '../../services/admin/AdminJobs';
import { AdminQwenCheck, qwenRunner } from '../../services/admin/AdminQwenCheck';
import { createAdminServer } from '../../services/admin/AdminServer';
import { readJson } from '../../services/admin/AdminFiles';
import { AdminQueries } from '../../services/live-vote/question-lab/AdminQueries';
import { AdminSourceMedia } from '../../services/admin/AdminSourceMedia';
import { AdminFeedback } from '../../services/admin/AdminFeedback';
import { AdminCoverPreview } from '../../services/admin/AdminCoverPreview';
import { AdminTitles } from '../../services/admin/AdminTitles';
import { AdminBilibiliLogin } from '../../services/admin/AdminBilibiliLogin';
import { AdminCommentReplies } from '../../services/admin/AdminCommentReplies';
import { AdminCommentFeedback } from '../../services/admin/AdminCommentFeedback';
import { AdminQQRecords } from '../../services/admin/AdminQQRecords';
import { AdminQQChat } from '../../services/admin/AdminQQChat';
import { AdminCampaignCandidates } from '../../services/admin/AdminCampaignCandidates';
import { AdminCampaignFeedback } from '../../services/admin/AdminCampaignFeedback';
import { AdminAsrStatus } from '../../services/admin/AdminAsrStatus';
import { AdminClipProgress } from '../../services/admin/AdminClipProgress';
import { ConfigProvider } from '../../core/config/ConfigProvider';
import { AITextGenerator } from '../../services/ai/AITextGenerator';
import { createFeedbackAgent } from '../../services/admin/AdminFeedbackAgent';
import { createFeedbackCompletion } from '../../services/admin/AdminFeedbackClient';
import { AdminQQKnowledge } from '../../services/admin/AdminQQKnowledge';
import { qqKnowledgeFile } from '../../services/qqbot/QQKnowledgeBase';
import { AdminPreUploadPeerCoverage } from '../../services/admin/AdminPreUploadPeerCoverage';
import { AdminAIVideoQueue } from '../../services/admin/AdminAIVideoQueue';
import { AdminSuiButton } from '../../services/admin/AdminSuiButton';
import { AdminSuiButtonCatalog } from '../../services/admin/AdminSuiButtonCatalog';

export function startAdminService(): void {
  const root = getProjectRoot(), tokenFile = path.join(root, 'data/runtime/admin/access-token');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, randomBytes(32).toString('hex'), { encoding: 'utf8', flag: 'wx' });
  const configs = new AdminConfigStore(root, process.env.ADMIN_VOTE_CONFIG);
  const roots = () => {
    const production = readJson(path.join(root, 'config/production.json'), {}), vote = configs.rawVote();
    return [...new Set<string>([production.webhook?.endpoints?.mikufans?.basePath, production.audio?.storage?.archiveTargetBasePath,
      ...Object.values(vote.questions?.recordingRoots || {}).flat()].filter(value => typeof value === 'string'))];
  };
  const runner = createCommandRunner(root, process.env.ADMIN_PYTHON);
  const jobs = new AdminJobs(path.join(root, 'data/runtime/admin/jobs'), runner);
  const queries = AdminQueries.fromFile(configs.path('live-vote'));
  const sourceMedia = new AdminSourceMedia(path.join(root, 'data/runtime/admin/source-previews'),
    () => readJson(path.join(root, 'config/production.json'), {}).audio?.ffmpeg?.path || 'ffmpeg');
  const clips = new AdminClipStore(root, roots);
  const peerRequest = async (prompt: string) => {
    await ConfigProvider.initialize({ configPath: path.join(root, 'config/production.json') });
    return new AITextGenerator().generateText(prompt, { temperature: 0.1, maxTokens: 6000, timeout: 120000 });
  };
  const peerCoverage = new AdminPreUploadPeerCoverage(root, clips, async () => {
    await ConfigProvider.initialize({ configPath: path.join(root, 'config/production.json') });
    return ConfigProvider.reload();
  }, peerRequest);
  const feedback = new AdminFeedback(clips, jobs, runner, peerRequest, createFeedbackAgent(async (messages, tools) => {
    await ConfigProvider.initialize({ configPath: path.join(root, 'config/production.json') });
    return createFeedbackCompletion(ConfigProvider.getConfig() as any)(messages, tools);
  }), true, peerCoverage);
  const covers = new AdminCoverPreview(root, process.env.ADMIN_PYTHON);
  const titles = new AdminTitles(path.join(root, 'data/runtime/admin/title-choices'), clips, jobs, async prompt => {
    await ConfigProvider.initialize({ configPath: path.join(root, 'config/production.json') });
    return new AITextGenerator().generateText(prompt, { temperature: 0.6, maxTokens: 1800, timeout: 120000 });
  }, () => readTitlePairs(path.join(root, 'data/runtime')));
  const bilibiliLogin = new AdminBilibiliLogin(configs, root);
  const commentReplies = new AdminCommentReplies(root);
  const commentFeedback = new AdminCommentFeedback(root);
  const qqRecords = new AdminQQRecords(root);
  const qqChat = new AdminQQChat(root);
  const qqKnowledge = new AdminQQKnowledge(qqKnowledgeFile(root));
  const campaignCandidates = new AdminCampaignCandidates(clips, roots,
    () => readJson(path.join(root, 'config/production.json'), {}).ownStreamClips?.campaigns || []);
  const campaignFeedback = new AdminCampaignFeedback(campaignCandidates, clips, jobs, runner, feedback);
  const asr = new AdminAsrStatus(root, { queueFile: process.env.WHISPER_QUEUE_FILE, logFile: process.env.ADMIN_ASR_LOG_FILE });
  asr.startHistoryIndex();
  const clipProgress = new AdminClipProgress(root);
  const videoQueuePath = readJson(path.resolve(root, process.env.ADMIN_QQ_CONFIG || 'config/qqbot.example.json'), {}).videos?.queuePath;
  const aiVideoQueue = typeof videoQueuePath === 'string' && videoQueuePath.trim() ? new AdminAIVideoQueue(path.resolve(root, videoQueuePath)) : undefined;
  const buttonWorkspace = path.resolve(process.env.SUI_BUTTON_WORKSPACE_ROOT || 'D:/files/videos/DDTV录播/25788785_岁己SUI/_workspaces/sui-buttons');
  const buttonOutput = path.resolve(process.env.SUI_BUTTON_OUTPUT_ROOT || 'D:/files/videos/剪映输出/岁己按钮音声输出');
  const suiButtons = new AdminSuiButton(root, buttonWorkspace, buttonOutput);
  const buttonRepo = path.resolve(process.env.SUI_BUTTON_REPO_ROOT || 'D:/workspace/external/suiji-sui-button');
  const suiButtonCatalog = new AdminSuiButtonCatalog(buttonRepo, path.join(root, 'data/runtime/admin/sui-button-waveforms'));
  const qwen = new AdminQwenCheck(path.join(root, 'data/runtime/admin/qwen-checks'), clips, jobs,
    qwenRunner(root, () => readJson(path.join(root, 'config/production.json'), {}).audio?.ffmpeg?.path || 'ffmpeg'));
  const aiUsage = () => readAIUsage(path.join(root, 'data/runtime/ai-usage'), pricing);
  const app = createAdminServer({ aiUsage, qwen, configs, clips, jobs, queries, sourceMedia, feedback, covers, titles, bilibiliLogin, commentReplies, commentFeedback, qqRecords, qqChat, qqKnowledge, campaignCandidates, campaignFeedback, asr, clipProgress, aiVideoQueue, suiButtons, suiButtonCatalog }, fs.readFileSync(tokenFile, 'utf8').trim());
  const port = Number(process.env.ADMIN_PORT || 15127);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('ADMIN_PORT 无效');
  const server = app.listen(port, '127.0.0.1', () => console.log(`管理 API: http://127.0.0.1:${port}`));
  const stop = () => { queries.stop(); asr.close(); qqKnowledge.close(); server.close(); void jobs.flush().then(() => process.exit()); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
if (require.main === module) startAdminService();
