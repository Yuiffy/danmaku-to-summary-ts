export const clipStages: Record<string, string> = {
  earlyCampaign: '活动提前切片', recordingJob: '指定录播切片', activity: '活动切片',
  topics: '关键词切片', own: '本场选材与制作', songs: '歌切', games: '游戏完整切片', watch: '同步视听'
};
export const clipPhases: Record<string, string> = {
  recall: '分段选材', rank: '全局排序', detail: '细编', boundary: '独立边界审核', repair: '修正边界',
  coverage: '选材复核', actor: '人物与对白核对', source: '核对原片', story: '精切脚本', effects: '画面设计',
  precision: '精切', quality: '质量复核', publication: '投稿终审', analysis: '内容分析', frames: '抽帧',
  decode: '解码', baseline: '制作初版', media: '处理视频', register: '登记成片', enqueue: '提交投稿队列'
};
export const clipWaits = { ai: '等待 AI', asr: '等待语音识别释放资源', cpu: 'CPU 繁忙，限线程处理', overlap: '与语音识别并行，限线程处理' };
export type ClipDelivery = 'review' | 'queued' | 'uploading' | 'uploaded' | 'failed' | 'unknown' | 'duplicate';
export interface ClipProgressItem {
  id: string;
  roomId: string;
  streamerName: string;
  title: string;
  status: 'processing' | 'pending' | 'retry_wait' | 'interrupted' | 'done' | 'failed';
  enqueuedAt?: string;
  stage?: string;
  lane?: 'archive';
  steps?: string[];
  videos?: {
    automatic?: boolean;
    total: number; processed: number; rendered: number; refined: number; needsReview: number; failed: number; updatedAt: string;
    phase: 'production' | 'final_review';
    items: { index: number; state: 'waiting' | 'rendering' | 'rendered' | 'needs_review' | 'failed'; review?: 'pending' | 'passed' | 'failed';
      finalReview?: 'pending' | 'passed' | 'failed'; title?: string; edition?: 'initial' | 'ordinary' | 'highlight_first' | 'precision';
      previewKey?: string; issue?: string; uploadId?: number; delivery?: ClipDelivery }[];
  };
  completedStages: string[];
  usage?: { requests: number; promptTokens: number | null; completionTokens: number | null; cachedTokens: number | null;
    knownEstimatedUsd: number; unknownCostRequests: number; unknownUsageRequests: number };
  updatedAt?: string;
  activity?: { label: string; at: string; startedAt?: string; stageStartedAt?: string; waitReason?: string;
    mediaMs?: number; mediaDurationMs?: number; speed?: number;
    index?: number; frame?: number; total?: number; waitingForAi?: number; aiFinished?: number; asrWaitMs?: number };
  stale: boolean;
  attempts: number;
  nextAttemptAt?: string;
  logAvailable: boolean;
  progressAvailable: boolean;
  error?: string;
  warning?: string;
  retryable?: boolean;
}
export interface ClipProgressStatus {
  observedAt: string;
  worker: 'online' | 'offline' | 'unknown';
  heartbeatAt?: string;
  activeJobs: number;
  queuedJobs: number;
  unreadableJobs: number;
  queue: ClipProgressItem[];
  recent: ClipProgressItem[];
  latestOutput?: ClipProgressItem;
}
