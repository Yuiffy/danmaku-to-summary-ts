/** Serializable control-plane contracts shared by the UI and the operator service. */
import type { TitleDecision } from './titles';
export interface CoverSelection {
  time: number;
  part: number;
  text: string;
  crop?: { x: number; y: number; width: number; height: number };
}
export interface ConfigDocument {
  name: string;
  revision: string;
  value: Record<string, any>;
  updatedAt: string;
}
export interface ClipSummary {
  id: number;
  precisionMarked?: boolean;
  precisionPreview?: boolean;
  /** Separate revisions. A submission receipt is not a moderation decision. */
  precisionEdits?: { id: number; title: string; bvid?: string }[];
  title: string;
  status: string;
  feedbackStatus?: string;
  reviewTitle?: string;
  subtitleExcerpt?: string;
  keywordTriggerSummary?: string;
  roomId: string;
  streamerName: string;
  start: string;
  duration: string;
  issues: string[];
  pendingCut: boolean;
  updatedAt: string;
}
export interface ClipList {
  clips: ClipSummary[];
  precisionIds?: number[];
  precisionPreviewCount?: number;
  total: number;
  page: number;
  counts: Record<string, number>;
  feedbackCounts: Record<string, number>;
  rooms: string[];
}
export const campaignCandidateSorts = ['session', 'score-desc', 'score-asc', 'number-asc', 'number-desc'] as const;
export type CampaignCandidateSort = typeof campaignCandidateSorts[number];
export interface CampaignCandidate {
  id: string;
  session: string;
  label: string;
  streamerName: string;
  roomId: string;
  recordedAt: string;
  streamTitle: string;
  title: string;
  reason: string;
  score?: number;
  start?: number;
  end?: number;
  previewAvailable: boolean;
}
export interface CampaignCandidateDetail {
  candidate: CampaignCandidate;
  subtitles: string;
  revision: string;
}
export interface PrecisionState {
  eligible: boolean;
  reason?: string;
  /** Only present when the editable input is a recording range without a finished cut. */
  sourceWindow?: { start: number; end: number };
  mark: { key: string; note: string; markedAt: string; stale: boolean } | null;
  preview?: { key: string; completedAt: string; available: boolean; stale: boolean };
  delivery?: PrecisionDelivery;
  deliveryIssue?: string;
  publicationJob?: Pick<AdminJob, 'id' | 'status' | 'phase' | 'updatedAt'> & { failure?: string };
}
/** Paths never leave the operator service. The stamp binds the reviewed copy and files. */
export interface PrecisionDelivery {
  stamp: string;
  title: string;
  description: string;
  coverText: string;
  tags: string[];
  duration: number;
  subtitles: string;
  registeredId?: number;
  status?: string;
  blocked?: string;
  peerCoverage?: ClipDetail['evidence']['preUploadPeerCoverage'];
}
export interface PrecisionHandoff extends PrecisionState {
  id: number;
  title: string;
  uploadAuthorized: false;
}
export interface ClipDetail {
  clip: ClipSummary;
  precision?: PrecisionState;
  keywordTriggers?: import('./keywordTriggers').KeywordTrigger[];
  sourceBroadcast?: { title?: string; recordedAt?: string };
  uploadJob?: { id: string; cancelling: boolean; submissionStarted: boolean };
  revision: string;
  title: string;
  description: string;
  coverText: string;
  coverSelection?: CoverSelection;
  tags: string[];
  commentSuggestions: { timestamp: string; content: string; sourceCueId?: string }[];
  subtitles: string;
  previewSubtitles: string;
  source: { available: boolean; start: number; end: number; subtitles: string };
  partSubtitles: string;
  pendingRebuild: boolean;
  mediaSubtitles: boolean;
  category: 'clip' | 'activity' | 'game';
  songReview?: import('./songReview').SongReview;
  parts: { title: string; duration: number; subtitles: boolean }[];
  media: boolean;
  mediaRevision?: string;
  sourceRevision?: string;
  preview: boolean;
  cover: boolean;
  evidence: Record<string, any>;
}
export interface PeerCoverageHistoryItem {
  id: string;
  checkedAt: string;
  checkpoint?: 'precision' | 'upload';
  support?: unknown;
  status: string;
  reason: string;
  cached: boolean;
  searchIndexCheckedAt?: string;
  title: string;
  host: string;
  sourceWindow?: { start: number; end: number };
  searches: { query: string; bvids: string[]; previousBvids?: string[]; results: Record<string, any>[] }[];
  matches: Record<string, any>[];
  matchCount: number;
  searchCount: number;
  evidenceSha256?: string;
}
export interface AdminJob {
  id: string;
  action: string;
  target: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  output: string;
  exitCode?: number;
  note?: string;
  revision?: string;
  phase?: string;
  plan?: Record<string, unknown>;
  edits?: Record<string, unknown>;
  peerCoverageOverride?: boolean;
  titleChoice?: TitleDecision;
}
export interface ReminderView {
  configured: boolean;
  runningEnabled: boolean;
  roomId?: string;
  policy?: Record<string, any>;
  state?: {
    enabled: boolean;
    items: { id: string; name: string; enabled: boolean; templates: string[] }[];
    receipts: { day: string; id: string; at: number; text: string; status: string; notified: boolean }[];
    pausedSession?: number;
  };
  pending: { id: string; createdAt: string; action: string }[];
  results?: { id: string; at: string; status: string; message: string }[];
}
