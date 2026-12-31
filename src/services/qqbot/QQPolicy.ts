import { QUESTION_TIMEOUT_MS } from '../live-vote/questions/QueryTiming';
import { RECORDING_QUESTION_MODELS } from '../../core/recordingQuestionModels';
import { investigationModel } from '../live-vote/questions/RecordingStats';
import { createHash } from 'crypto';
import { QQ_AGENT_LIMITS, type QQDiagnostic } from '../../core/admin/qqDiagnostics';
import { QQ_RECORD_ANSWER_CHARS } from '../../core/admin/qqRecords';
import { CommentReplyConfig, LIMITS, unsafeComment } from '../bilibili/comment-replies/CommentPolicy';
import { QQImageConfig, qqGroupImageRequested, qqImageReferenceRequested, qqMissingImageQuoteReply, validateQQImageConfig } from './QQImagePolicy';
import { QQImageEnvelope, QQImageInput, qqImageInput, qqImageReferenceId } from './QQImageInputPolicy';
import { QQBilibiliSource, qqBilibiliImageIntent, qqBilibiliSource } from './QQBilibiliPolicy';
import { QQVideoInput, qqVideoInput } from './QQVideoInputPolicy';
import type { QQChatMessage } from './QQChatTypes';
import { QQMediaAccess, validateQQMediaAccess } from './QQMediaAccess';
import { QQVideoConfig, validateQQVideoConfig, qqVideoMentioned, qqVideoRequested, qqVideoCollectRequested, qqVideoConfirmRequested, qqVideoStandaloneEdit } from './QQVideoPolicy';
import { QQVideoFrame, qqVideoFrameSelection } from './QQVideoFramePolicy';
import { qqImageIntentMode, type QQMediaIntent } from './QQMediaIntent';

export const QQ_MODEL = RECORDING_QUESTION_MODELS.default;
export const qqAnswerModel = (request: Pick<QQRequest, 'text' | 'imageInput' | 'videoInput'>) =>
  request.imageInput || request.videoInput ? QQ_MODEL : investigationModel(request.text, QQ_MODEL);
export const QQ_PRIVATE_REPLY = '鹿饼现在只在群聊里回答问题，请把我邀请进群，再艾特我来聊天吧～';
export const QQ_IMAGE_REPLY = '生图功能还在准备中，现在可以先在群里艾特我聊天、提问哦～';
export const QQ_FAILURE_REPLY = '鹿饼这次没能顺利回答，请稍后再来问我吧。';
// Only fixed public phrases may cross into chat, including for unknown or sensitive failures.
export function qqFailureReply(code: QQDiagnostic['code']): string {
  switch (code) {
    case 'truncated': return QQ_FAILURE_REPLY + '（生成内容过长，已被截断）';
    case 'timeout': return QQ_FAILURE_REPLY + '（查询超时，可以缩短时间范围再试）';
    case 'network': return QQ_FAILURE_REPLY + '（网络连接失败）';
    case 'http_error': return QQ_FAILURE_REPLY + '（服务暂时无法完成请求）';
    case 'empty_output': return QQ_FAILURE_REPLY + '（未收到有效内容）';
    case 'invalid_json': case 'invalid_output': case 'invalid_schema':
      return QQ_FAILURE_REPLY + '（返回内容格式异常）';
    case 'budget_exceeded': case 'turn_limit': case 'tool_limit':
      return QQ_FAILURE_REPLY + '（本次处理达到上限，请拆分请求）';
    case 'image_bytes': return QQ_FAILURE_REPLY + '（无法读取图片）';
    case 'image_size': case 'image_download_size': return QQ_FAILURE_REPLY + '（图片过大）';
    default: return QQ_FAILURE_REPLY + '（处理请求时出错）';
  }
}
export const QQ_QUOTA_REPLY = '鹿饼今天有点困困了，歇一会儿再来叫我吧～';
export const QQ_LIMITS = { outputChars: 1500, answerTokens: 3072, maxAgeMs: 240000, retentionMs: 86400000, maxReceipts: 10000,
  startsPerMinute: 5, userWindowMs: 18000000, userWindowReplies: 100, sendIntervalMs: 5000,
  timeoutMs: QUESTION_TIMEOUT_MS, privateIntervalMs: 600000, reservation: 262144, agentTurns: QQ_AGENT_LIMITS.modelCalls } as const;

export interface QQConfig extends QQMediaAccess {
  secretConfigPath?: string;
  credentialsPath?: string;
  providerConfigPath?: string;
  dailyTokenBudget: number;
  maxQueue: number;
  maxUserQueue: number;
  privateReply: string;
  groupMessageMode?: 'mention' | 'all';
  notificationConfigPath?: string;
  knowledge?: NonNullable<CommentReplyConfig['knowledge']> & { allConfiguredRooms?: boolean };
  images?: QQImageConfig;
  videos?: QQVideoConfig;
}
export interface QQInbound extends QQImageEnvelope {
  kind: string; rawEventType: string; senderId: string; senderName?: string; senderIsBot?: boolean;
  content: string; messageId: string; timestamp: string; groupOpenid?: string;
  msgIdx?: string;
  messageScene?: { ext?: unknown };
  mentions?: Array<{ is_you?: boolean; member_openid?: string; id?: string; scope?: string; bot?: boolean }>;
  chatContext?: QQChatMessage[];
}
export interface QQRequest {
  /** Authenticated non-self mention for quota lookup only. null means ambiguous or unavailable. */
  quotaTarget?: string | null;
  key: string; user: string; scope: 'group' | 'c2c'; targetId: string; msgId: string;
  /** Server-owned native quote; msgId still owns the current passive reply window. */
  replyMsgId?: string;
  /** Derived replies share the authenticated trigger's passive reply allowance. */
  replyWindowKey?: string;
  text: string; createdAt: number; senderName?: string;
  chatContext?: QQChatMessage[];
  quoteText?: string;
  missingImageQuote?: true;
  learningArchive?: 'saved' | 'partial' | 'failed';
  sceneQuoteIndex?: string;
  mediaIntent?: QQMediaIntent;
  imageInput?: QQImageInput;
  videoInput?: QQVideoInput;
  videoFrame?: QQVideoFrame;
  bilibiliInput?: QQBilibiliSource;
}
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[\w.-]{1,256}$/u.test(value);
export const qqDigest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export function qqLearningRequested(request: Pick<QQRequest, 'scope' | 'text'>): boolean {
  const text = request.text.trim();
  return request.scope === 'group' && !/(?:不要|不用|别|无需|不必|禁止|不想|不准|不需要).{0,10}(?:学|研究|借鉴|存|记)/u.test(text) &&
    /(?:^|[，,。！!\s])(?:请|麻烦|帮我|给我|鹿饼|你|去|先|也|好好|认真|来|再|可以|\s){0,12}(?:把.{1,40}?)?(?:学习(?!资料|方法|能力|计划|效率)|学一?下|学学|研究(?!生|所|院)|借鉴|学会|学着)/u.test(text);
}
export const qqBilibiliImageRequest = (request: Pick<QQRequest, 'text' | 'bilibiliInput'>) =>
  !!request.bilibiliInput && qqBilibiliImageIntent(request.text);
export const qqVideoConversation = (request: Pick<QQRequest, 'text' | 'bilibiliInput' | 'videoFrame' | 'mediaIntent'>) =>
  request.mediaIntent !== undefined ? request.mediaIntent === 'video' :
    request.videoFrame ? qqVideoRequested(request.text) : !qqBilibiliImageRequest(request) && qqVideoMentioned(request.text);
export const qqRequestImageGeneration = (request: Pick<QQRequest, 'text' | 'imageInput' | 'bilibiliInput' | 'videoFrame' | 'mediaIntent'>) =>
  qqImageReferenceRequested(request.text) ? false :
  request.mediaIntent !== undefined ? !!qqImageIntentMode(request.mediaIntent) :
    !qqVideoConversation(request) && qqGroupImageRequested(request.text, request.imageInput);
export const qqFrameDeliveryRequested = (request: QQRequest) => !!request.videoFrame &&
  !qqVideoConversation(request) && !qqRequestImageGeneration(request);

export function applyQQMediaIntent(request: QQRequest, intent: QQMediaIntent): void {
  request.mediaIntent = intent;
  if (!request.bilibiliInput || request.videoFrame) return;
  if (qqImageIntentMode(intent) && request.videoInput?.bilibili) {
    request.imageInput = { ...request.imageInput, urls: request.imageInput?.urls || [], videoFrames: true };
    delete request.videoInput;
  } else if (intent === 'video' && request.imageInput?.videoFrames && !request.videoInput) {
    request.videoInput = { urls: [], bilibili: request.bilibiliInput, invalid: !request.bilibiliInput.url };
    delete request.imageInput.videoFrames;
    if (!request.imageInput.urls.length && !request.imageInput.reply && !request.imageInput.invalid) delete request.imageInput;
  }
}

export function validateQQConfig(config: QQConfig): void {
  const nonempty = (value: unknown) => typeof value === 'string' && !!value.trim();
  if (!config || (config.secretConfigPath !== undefined ? !nonempty(config.secretConfigPath) :
    ![config.credentialsPath, config.providerConfigPath].every(nonempty)) ||
    !Number.isSafeInteger(config.dailyTokenBudget) || config.dailyTokenBudget < QQ_LIMITS.reservation ||
    !Number.isInteger(config.maxQueue) || config.maxQueue < 1 || config.maxQueue > 100 ||
    !Number.isInteger(config.maxUserQueue) || config.maxUserQueue < 1 || config.maxUserQueue > config.maxQueue ||
    typeof config.privateReply !== 'string' || !config.privateReply.trim() || Array.from(config.privateReply).length > 300 ||
    (config.groupMessageMode !== undefined && !['mention', 'all'].includes(config.groupMessageMode)) ||
    (config.notificationConfigPath !== undefined && !nonempty(config.notificationConfigPath)) ||
    /[\p{Cc}\p{Cf}]/u.test(config.privateReply) || unsafeComment(config.privateReply)) throw new Error('Invalid QQ bot configuration');
  validateQQMediaAccess(config);
  const k = config.knowledge;
  if (k && (k.allConfiguredRooms !== undefined && typeof k.allConfiguredRooms !== 'boolean' ||
    typeof k.runtimeConfigPath !== 'string' || !k.runtimeConfigPath.trim() || !/^[1-9]\d{0,24}$/u.test(k.roomId) ||
    !Array.isArray(k.collaborationRooms) || k.collaborationRooms.length > 3 || k.collaborationRooms.some(id =>
      typeof id !== 'string' || !/^[1-9]\d{0,24}$/u.test(id)))) throw new Error('Invalid QQ knowledge configuration');
  if (config.images) validateQQImageConfig(config.images);
  if (config.videos) validateQQVideoConfig(config.videos);
}

// QQ answers may need to explain privacy and permission boundaries. Reusing
// unsafeComment here would reject ordinary safety language such as “不会执行
// 命令” or “登录 Cookie / 密码不会直接显示”. Keep the stricter input gate,
// but only reject credential-shaped values and non-public payloads on output.
const QQ_UNSAFE_OUTPUT = /(?:(?:sessdata|bili_jct)\s*[:=：]\s*[a-z0-9_./+=-]{8,}|(?:cookie|密码|口令|令牌|api[ _-]?key|access[ _-]?token|bearer)\s*[:=：]\s*[a-z0-9_./+=-]{8,}|(?:sk|rk)-[a-z0-9]{12,}|BEGIN\s+[^\n]{0,80}PRIVATE\s+KEY|https?:\/\/|www\.|[a-z]:[\\/]|```|<\/?(?:script|tool)\b|tool_calls)/iu;

/** Validate a public QQ answer without blocking benign security explanations. */
export function safeQQDraft(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || /[@\p{Cc}\p{Cf}]/u.test(text.replace(/\n/gu, '')) || QQ_UNSAFE_OUTPUT.test(text)) return undefined;
  return text;
}

export function publishableQQAnswer(value: unknown): string | undefined {
  const text = safeQQDraft(value);
  return text && Array.from(text).length <= QQ_LIMITS.outputChars ? text : undefined;
}

export function publishableQQVideoReview(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (!text || Array.from(text).length > QQ_RECORD_ANSWER_CHARS || /[\p{Cc}\p{Cf}]/u.test(text.replace(/\n/gu, '')) ||
    /@/u.test(text.replace(/@(Image|Video|Audio) \d+/gu, '')) || QQ_UNSAFE_OUTPUT.test(text)) return;
  return text;
}

/** Only server-formatted reference catalogues can use the archive's longer text capacity. */
export function publishableQQReferenceReply(value: unknown): string | undefined {
  if (typeof value !== 'string' || /@/u.test(value)) return;
  return publishableQQVideoReview(value);
}

/** Only call on authenticated SDK events. Nickname/plain-text @ strings grant no authority. */
export function qqRequest(message: QQInbound, now: number, botId?: string): QQRequest | undefined {
  if (!message || !opaque(message.senderId) || !opaque(message.messageId) || message.senderIsBot || message.senderId === botId) return;
  const scope = message.kind;
  if (scope !== 'group' && scope !== 'c2c') return;
  if (scope === 'c2c' && message.rawEventType !== 'C2C_MESSAGE_CREATE') return;
  if (scope === 'group' && (message.rawEventType !== 'GROUP_AT_MESSAGE_CREATE' &&
    !(message.rawEventType === 'GROUP_MESSAGE_CREATE' && Array.isArray(message.mentions) && message.mentions.some(item => item?.is_you === true)))) return;
  const targetId = scope === 'group' ? message.groupOpenid : message.senderId;
  const createdAt = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN;
  if (!opaque(targetId) || !Number.isFinite(createdAt) || createdAt > now + 60000 || now - createdAt >= QQ_LIMITS.maxAgeMs) return;
  if (typeof message.content !== 'string' || message.content.length > 20000) return;
  let text = message.content.normalize('NFKC').replace(/<@!?[\w.-]+>/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const mergedForwardMarker = '[群聊的聊天记录]';
  if (text.includes(mergedForwardMarker)) {
    const marker = text.indexOf(mergedForwardMarker);
    const prefix = text.slice(0, marker).trim();
    text = `${prefix}${prefix ? ' ' : ''}${mergedForwardMarker}`;
    text = Array.from(text).slice(0, LIMITS.inputChars).join('').trim();
  } else if (Array.from(text).length > LIMITS.inputChars) return;
  const senderName = typeof message.senderName === 'string' ? Array.from(message.senderName.normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 80).join('') : '';
  const elements = scope === 'group' && Array.isArray(message.msgElements) ? message.msgElements : [];
  const quoted = qqImageReferenceId(message.refMsgIdx) ? elements.find(item => item?.msg_idx === message.refMsgIdx) : undefined;
  const quote = (quoted ?? (message.msgType === 103 ? elements[0] : undefined))?.content;
  const bili = scope === 'group' ? qqBilibiliSource(text, quote) : { text };
  const quoteText = !bili.source && typeof quote === 'string' ? quote.split(mergedForwardMarker, 1)[0].slice(0, 1500).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() : '';
  text = bili.text;
  const biliImage = qqBilibiliImageIntent(text);
  const attachedVideo = scope === 'group' ? qqVideoInput(message) : undefined;
  const image = scope === 'group' ? qqImageInput(message, { excludeAnimated: !!attachedVideo && qqVideoRequested(text) }) : undefined;
  // SDK 1.0.5 replaces ref_msg_idx with the first element index on type 103 quotes.
  const ext = message.messageScene?.ext;
  const sceneRefs = image?.reply && message.msgType === 103 && Array.isArray(ext) ? ext
    .map(value => typeof value === 'string' ? /^ref_msg_idx\s*=\s*(.+)$/u.exec(value.trim())?.[1] : undefined)
    .filter(qqImageReferenceId) : [];
  const videoFrame = scope === 'group' && (attachedVideo || !bili.source && !image?.urls.length) ? qqVideoFrameSelection(text).frame : undefined;
  const videoInput = attachedVideo || (bili.source && !biliImage ? { urls: [], bilibili: bili.source, invalid: !bili.source.url } : undefined);
  // A video quote is not a missing own-image receipt. Keep actual image attachments alongside it.
  const imageInput = videoFrame ? { urls: [], videoFrames: true } : bili.source && biliImage && !attachedVideo ? {
    ...(image?.urls.length || image?.invalid ? image : { urls: [] }), videoFrames: true
  } :
    videoInput && !image?.urls.length && !image?.invalid ? undefined : image;
  const others = scope === 'group' && Array.isArray(message.mentions)
    ? message.mentions.filter(item => item && !item.is_you && (!botId || item.id !== botId && item.member_openid !== botId)) : [];
  const member = others.length === 1 && !others[0].bot && others[0].scope !== 'all' ? others[0].member_openid : undefined;
  return { key: qqDigest(JSON.stringify([scope, targetId, message.messageId])),
    ...(others.length ? { quotaTarget: opaque(member) ? qqDigest(JSON.stringify([scope, member])) : null } : {}),
    user: qqDigest(JSON.stringify([scope, message.senderId])), scope, targetId, msgId: message.messageId, text, createdAt,
    ...(senderName ? { senderName } : {}), ...(quoteText ? { quoteText } : {}),
    ...(sceneRefs.length === 1 && sceneRefs[0] !== image?.reply ? { sceneQuoteIndex: sceneRefs[0] } : {}),
    ...(imageInput ? { imageInput } : {}), ...(videoInput ? { videoInput } : {}), ...(videoFrame ? { videoFrame } : {}),
    ...(bili.source ? { bilibiliInput: bili.source } : {}),
    ...(Array.isArray(message.chatContext) ? { chatContext: message.chatContext.slice(-80) } : {}) };
}

/** Only a trusted ordinary group event can lend a window for already generated images; never for a model call. */
export function qqImageReplyTrigger(message: QQInbound, now: number, botId?: string): QQRequest | undefined {
  if (message?.kind !== 'group' || message.rawEventType !== 'GROUP_MESSAGE_CREATE') return;
  return qqRequest({ ...message, rawEventType: 'GROUP_AT_MESSAGE_CREATE' }, now, botId);
}

export function qqFixedReply(request: QQRequest, config: QQConfig, awaitingMediaIntent = false): string | undefined {
  if (request.scope === 'c2c') return config.privateReply;
  if (!request.text) return request.bilibiliInput ? 'B站素材已收到。可以说“读取字幕”“参考这段视频画一张图”或“截取5到12秒，再生成……的视频”。' :
    '我在～在艾特后面写上想聊的话，或者带上主播、原话和日期来提问吧。';
  if (request.bilibiliInput && !request.bilibiliInput.url) return '请附上一个B站视频链接或BV号。QQ分享卡片需要带有可读取的原视频链接。';
  if (config.images?.enabled && !request.videoInput && !request.bilibiliInput && !qqVideoConversation(request)) {
    const missingImage = qqMissingImageQuoteReply(request);
    if (missingImage) return missingImage;
  }
  if (awaitingMediaIntent) return;
  const videoRequest = request.mediaIntent === undefined ? !qqBilibiliImageRequest(request) && qqVideoRequested(request.text) :
    request.mediaIntent === 'video';
  if ((videoRequest || !qqRequestImageGeneration(request) && !request.videoFrame && !qqBilibiliImageRequest(request) &&
    (qqVideoCollectRequested(request.text) || qqVideoConfirmRequested(request.text) || qqVideoStandaloneEdit(request.text, !!request.videoInput))) &&
    !config.videos?.enabled) return '视频功能暂未开启，可以先在群里艾特我聊天或生图。';
  if (qqRequestImageGeneration(request) && !config.images?.enabled) return QQ_IMAGE_REPLY;
  return undefined;
}
