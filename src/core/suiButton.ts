export type SuiButtonStatus = 'awaiting_source_review' | 'cut_queued' | 'awaiting_audio_review' | 'approved' | 'rejected' | 'failed';

export const SUI_BUTTON_CATEGORIES = [
  { key: '2025小岁', label: '2025小岁' },
  { key: 'suiShortVoice', label: '短句' },
  { key: 'daily languages', label: '日常用语' },
  { key: 'excited loud', label: '大声' },
  { key: 'specialWow', label: '怪叫' },
  { key: 'fishGaming', label: '潜水员戴夫' },
  { key: 'fishGaming 3D mic P1', label: '人头麦戴夫1' },
  { key: 'fishGaming 3D mic P2', label: '人头麦戴夫2' },
  { key: 'fishGaming 3D mic P3', label: '人头麦戴夫3' },
  { key: 'suiSong', label: '小唱' },
  { key: 'suiLongVoice', label: '长句' },
  { key: 'bad words', label: '不好说的话' },
] as const;

export type SuiButtonCategory = typeof SUI_BUTTON_CATEGORIES[number]['key'];
export const DEFAULT_SUI_LIVE_URL = 'https://live.bilibili.com/25788785';

export interface SuiButtonSourceMetadata {
  videoUrl: string;
  liveUrl?: string;
  liveTitle?: string;
  title?: string;
  author?: string;
  start?: number;
  end?: number;
}

export interface SuiButtonRequest {
  label?: string;
  raw: string;
}

export interface SuiButtonTask {
  id: string;
  status: SuiButtonStatus;
  createdAt: string;
  updatedAt: string;
  sourceUrl: string;
  canonicalUrl?: string;
  sourceTitle?: string;
  sourceAuthor?: string;
  sourceLiveUrl?: string;
  sourceLiveTitle?: string;
  sourceMetadata?: SuiButtonSourceMetadata;
  sourceVideoPath?: string;
  sourceDuration?: number;
  candidateStart?: number;
  candidateEnd?: number;
  sourceReviewedAt?: string;
  sourceReviewNote?: string;
  audioPath?: string;
  audioDuration?: number;
  audioReviewedAt?: string;
  audioReviewNote?: string;
  outputPath?: string;
  label: string;
  category?: SuiButtonCategory;
  buttonText?: string;
  remoteSubmissionStatus?: 'not_submitted' | 'prepared' | 'submitted' | 'failed';
  remoteSubmissionUrl?: string;
  remoteSubmittedAt?: string;
  requestedBy?: { uid: string; name?: string };
  requestOrigin: 'web' | 'comment';
  commentKey?: string;
  error?: string;
}

const normalize = (value: string) => value.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();

export function parseSuiButtonRequest(value: string): SuiButtonRequest | undefined {
  const raw = normalize(value);
  if (!raw || !/(?:加入|添加|收录|做成|做个|制作).{0,10}(?:岁己|小岁|SUI).{0,10}按钮|(?:岁己|小岁|SUI).{0,10}按钮.{0,10}(?:加入|添加|收录|做成|制作)/iu.test(raw)) return undefined;
  const label = raw.match(/(?:叫|名称|命名|名字)\s*[“"「]?([^”"」。，,]{1,60})/u)?.[1]?.trim();
  return { raw, ...(label ? { label } : {}) };
}

export function sourceUrlForComment(oid: string, type: number): string | undefined {
  if (type !== 1 || !/^\d+$/u.test(oid)) return undefined;
  return `https://www.bilibili.com/video/av${oid}/`;
}

export function defaultButtonLabel(title?: string): string {
  const clean = normalize(title || '');
  const withoutPrefix = clean.replace(/^【自用循环[^】]*】\s*/u, '').replace(/【岁己SUI】/gu, '').trim();
  return normalize(withoutPrefix || '岁己按钮音声').slice(0, 80);
}

export function defaultButtonCategory(): SuiButtonCategory {
  return 'suiShortVoice';
}

export function defaultButtonText(label?: string): string {
  return normalize(label || '岁己按钮音声').slice(0, 200);
}

export function isSuiButtonCategory(value: unknown): value is SuiButtonCategory {
  return typeof value === 'string' && SUI_BUTTON_CATEGORIES.some(category => category.key === value);
}

export function validButtonWindow(start: unknown, end: unknown, duration?: number): boolean {
  const left = Number(start), right = Number(end);
  return Number.isFinite(left) && Number.isFinite(right) && left >= 0 && right > left && right - left <= 300 &&
    (duration === undefined || right <= duration + 0.25);
}
