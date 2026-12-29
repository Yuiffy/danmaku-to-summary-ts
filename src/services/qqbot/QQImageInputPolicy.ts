/** Only authenticated SDK attachments or QQ's marked merged-forward transcript supply image URLs. */
export const QQ_IMAGE_DOWNLOAD_BYTES = 32 * 1024 * 1024;
export const QQ_IMAGE_NORMALIZED_BYTES = 10 * 1024 * 1024;
export const QQ_IMAGE_TOTAL_BYTES = 64 * 1024 * 1024;
export interface QQImageAttachment { content_type: string; url: string }
export interface QQImageEnvelope {
  attachments?: QQImageAttachment[];
  refMsgIdx?: string;
  msgType?: number;
  /** QQ serializes merged-forward attachment metadata into the authenticated message content. */
  content?: string;
  msgElements?: Array<{ msg_idx?: string; content?: string; attachments?: QQImageAttachment[] }>;
}
export interface QQImageInput { urls: string[]; reply?: string; invalid?: boolean; videoFrames?: boolean }
export interface QQImageInputOptions { excludeAnimated?: boolean }
export interface QQImageInputDiagnostic {
  messageType?: number; hasReference: boolean; attachmentCount: number; elementCount: number;
  elementAttachmentCount: number; sourceCount: number; inputPresent: boolean; invalid: boolean;
  urlDiagnosticsVersion?: 1;
  rejectedImageUrls?: Array<{ source: 'attachment' | 'element'; reason: string; shape: string; hostname?: string }>;
  attachmentDiagnosticsVersion?: 1;
  unclassifiedAttachments?: Array<{ source: 'attachment' | 'element'; contentType: 'missing' | 'image_noncanonical' | 'video' | 'octet_stream' | 'other'; url: 'missing' | 'allowed' | 'rejected' }>;
}
export const QQ_IMAGE_INPUT_LIMIT = 8;
export const qqImageReferenceId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\p{Cc}\p{Cf}]/u.test(value);

export function qqImageAttachmentUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || url.hash ||
      !['multimedia.nt.qq.com', 'multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn'].includes(url.hostname)) return;
    url.protocol = 'https:';
    return url.href;
  } catch { return; }
}

/**
 * QQ group merged-forward messages expose their child image URLs in a platform
 * generated transcript when `msg_elements` omits the child attachments. Keep
 * this narrowly bound to the transcript/attachment shape so ordinary user text
 * can never turn an arbitrary URL into an image source.
 */
function qqMergedForwardImageAttachments(content: unknown): QQImageAttachment[] {
  if (typeof content !== 'string' || !content.includes('[群聊的聊天记录]')) return [];
  const images: QQImageAttachment[] = [];
  const attachmentPattern = /\[附件\d+\]\s*类型\s*[:：]\s*图片(?:\s|$)[\s\S]{0,2048}?\bURL\s*[:：]\s*(https?:\/\/[^\s]+)/gu;
  for (const match of content.matchAll(attachmentPattern)) images.push({ content_type: 'image/*', url: match[1] });
  return images;
}

export function qqImageInput(message: QQImageEnvelope, options: QQImageInputOptions = {}): QQImageInput | undefined {
  const elements = Array.isArray(message.msgElements) ? message.msgElements : [];
  const isImage = (item: QQImageAttachment) => typeof item?.content_type === 'string' && item.content_type.startsWith('image/') &&
    !(options.excludeAnimated && /^image\/gif(?:;|$)/iu.test(item.content_type.trim()));
  const element = (qqImageReferenceId(message.refMsgIdx) ? elements.find(item => item?.msg_idx === message.refMsgIdx) : undefined) ||
    elements.find(item => Array.isArray(item?.attachments) && item.attachments.some(isImage)) || elements[0];
  // Preserve the native quote index when a new attachment is present too.
  // The attachment-bearing element may have its own msg_idx.
  const reference = qqImageReferenceId(message.refMsgIdx) ? message.refMsgIdx :
    message.msgType === 103 ? element?.msg_idx : undefined;
  const reply = qqImageReferenceId(reference) ? reference : undefined;
  // These are authenticated attachment fields; optional quote indices/type are not prerequisites for image bytes.
  // A merged-forward quote can expose one attachment-bearing element per forwarded
  // message. Keep all such elements in their received order instead of using only
  // the first one.
  const elementAttachments = elements.flatMap(item => Array.isArray(item?.attachments) ? item.attachments : []);
  const mergedForwardAttachments = [
    ...(reply ? elements.flatMap(item => qqMergedForwardImageAttachments(item?.content)) : []),
    ...qqMergedForwardImageAttachments(message.content)
  ];
  const attachments = qqImageReferenceId(message.refMsgIdx)
    ? [...elementAttachments, ...(Array.isArray(message.attachments) ? message.attachments : []), ...mergedForwardAttachments]
    : elementAttachments.some(isImage) ? [...elementAttachments, ...mergedForwardAttachments] :
      [...(Array.isArray(message.attachments) ? message.attachments : []), ...mergedForwardAttachments];
  const images = Array.isArray(attachments) ? attachments.filter(isImage) : [];
  if (!images.length && !reply) return;
  const urls = images.map(item => qqImageAttachmentUrl(item.url));
  const invalid = urls.some(url => !url);
  const valid = urls.filter((url): url is string => !!url);
  return { urls: mergedForwardAttachments.length ? [...new Set(valid)] : valid,
    ...(reply ? { reply } : {}), ...(invalid ? { invalid } : {}) };
}

/** Observe rejected URL structure without retaining paths, queries, credentials or raw values. No admission changes. */
function rejectedImageUrl(value: unknown): { reason: string; shape: string; hostname?: string } | undefined {
  if (qqImageAttachmentUrl(value)) return;
  if (typeof value !== 'string') return { reason: 'not_string', shape: 'not_string' };
  const shape = !value ? 'empty' : value.startsWith('//') ? 'protocol_relative' : /^[a-z][a-z\d+.-]*:/iu.test(value) ? 'absolute' : 'no_scheme';
  if (value.length > 4096) return { reason: 'too_long', shape };
  let url: URL;
  try { url = new URL(value.startsWith('//') ? `https:${value}` : value); }
  catch { return { reason: 'malformed_url', shape }; }
  // Hostnames only: never output url.href, port, username, password, path, hash or query.
  const hostname = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,24}$/iu.test(url.hostname) && url.hostname.length <= 128 ? url.hostname : undefined;
  return { reason: !['https:', 'http:'].includes(url.protocol) ? 'protocol' : url.username || url.password ? 'credentials' :
    url.port ? 'port' : url.hash ? 'fragment' : 'hostname', shape, ...(hostname ? { hostname } : {}) };
}

/** Log only bounded structure and rejected hostnames, never URLs, quoted content or platform identifiers. */
export function qqImageInputDiagnostic(message: QQImageEnvelope, input?: QQImageInput): QQImageInputDiagnostic {
  const elements = Array.isArray(message.msgElements) ? message.msgElements : [];
  const count = (items: unknown) => Array.isArray(items) ? Math.min(32, items.length) : 0;
  const rejectedImageUrls: NonNullable<QQImageInputDiagnostic['rejectedImageUrls']> = [];
  const unclassifiedAttachments: NonNullable<QQImageInputDiagnostic['unclassifiedAttachments']> = [];
  const inspect = (items: unknown, source: 'attachment' | 'element') => {
    if (!Array.isArray(items)) return;
    for (const item of items.slice(0, 32)) {
      if (typeof item?.content_type !== 'string' || !item.content_type.startsWith('image/')) {
        if (unclassifiedAttachments.length < QQ_IMAGE_INPUT_LIMIT) {
          const type = typeof item?.content_type === 'string' ? item.content_type.trim().toLowerCase() : '';
          unclassifiedAttachments.push({ source, contentType: !type ? 'missing' : type === 'image' || type.startsWith('image/') ? 'image_noncanonical' :
            type.startsWith('video/') ? 'video' : type === 'application/octet-stream' ? 'octet_stream' : 'other',
            url: !item?.url ? 'missing' : qqImageAttachmentUrl(item.url) ? 'allowed' : 'rejected' });
        }
        continue;
      }
      if (rejectedImageUrls.length >= QQ_IMAGE_INPUT_LIMIT) continue;
      const diagnostic = rejectedImageUrl(item.url);
      if (diagnostic) rejectedImageUrls.push({ source, ...diagnostic });
    }
  };
  inspect(message.attachments, 'attachment');
  for (const element of elements.slice(0, 32)) inspect(element?.attachments, 'element');
  return {
    ...(Number.isSafeInteger(message.msgType) && message.msgType! >= 0 && message.msgType! <= 65535 ? { messageType: message.msgType } : {}),
    hasReference: !!input?.reply || qqImageReferenceId(message.refMsgIdx), attachmentCount: count(message.attachments),
    elementCount: count(elements), elementAttachmentCount: Math.min(32, elements.slice(0, 32).reduce((sum, item) => sum + count(item?.attachments), 0)),
    sourceCount: input?.urls.length || 0, inputPresent: !!input, invalid: input?.invalid === true,
    ...(rejectedImageUrls.length ? { urlDiagnosticsVersion: 1, rejectedImageUrls } : {}),
    ...(unclassifiedAttachments.length ? { attachmentDiagnosticsVersion: 1, unclassifiedAttachments } : {})
  };
}
