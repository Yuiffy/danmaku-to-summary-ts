export interface QQBilibiliSource { url?: string }

const VIDEO_ID = /^(?:BV[A-Za-z0-9]{10}|av[1-9]\d{0,19})$/u;
const HOSTS = new Set(['www.bilibili.com', 'bilibili.com', 'm.bilibili.com']);

function canonicalBilibili(value: string): string | undefined {
  if (VIDEO_ID.test(value)) return `https://www.bilibili.com/video/${value}/`;
  const url = new URL(value.startsWith('http') ? value : `https://${value}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return;
  if (url.hostname === 'b23.tv' && /^\/[A-Za-z0-9]+\/?$/u.test(url.pathname)) return `https://b23.tv${url.pathname}`;
  if (!HOSTS.has(url.hostname)) return;
  const id = /^\/video\/([^/]+)\/?$/u.exec(url.pathname)?.[1];
  const pages = url.searchParams.getAll('p');
  if (!id || !VIDEO_ID.test(id) || pages.length > 1 || (pages.length && !/^[1-9]\d{0,5}$/u.test(pages[0]))) return;
  return `https://www.bilibili.com/video/${id}/${pages[0] && pages[0] !== '1' ? `?p=${pages[0]}` : ''}`;
}

/** Only the current message or the SDK-selected quote can bind a Bilibili source. */
export function qqBilibiliSource(text: string, quote?: string): { text: string; source?: QQBilibiliSource } {
  const extract = (value: string, candidates: Set<string>) => value.replace(
    /(?<![\w./])(?:(?:https?:\/\/|(?=(?:(?:www|m)\.)?bilibili\.com\/|b23\.tv\/))[^\s"'<>,，。！!；;）)\]}]+|\b(?:BV[A-Za-z0-9]{10}|av[1-9]\d{0,19})\b)/gu,
    token => {
      try {
        const canonical = canonicalBilibili(token);
        if (canonical) { candidates.add(canonical); return ' '; }
      } catch { /* Leave unrelated URLs for the existing input policy. */ }
      return token;
    });
  const candidates = new Set<string>();
  const creative = extract(text, candidates).replace(/\s+/gu, ' ').trim();
  const quoted = typeof quote === 'string' ? quote.slice(0, 12000).replace(/\\\//gu, '/').replace(/&amp;/gu, '&') : '';
  if (!candidates.size) extract(quoted, candidates);
  if (candidates.size === 1) return { text: creative, source: { url: [...candidates][0] } };
  if (candidates.size > 1 || /(?:\[QQ小程序\].{0,100}(?:哔哩哔哩|bilibili|PV)|"app"\s*:\s*"com\.bilibili\.)/isu.test(quoted)) {
    return { text: creative, source: {} };
  }
  return { text };
}

export function qqBilibiliImageIntent(text: string): boolean {
  return /生图|画(?:一?[张个幅]|一下)|绘制|(?:生成|制作|做成)(?:(?!视频)[^，。！？,!?]){0,20}(?:图片|海报|封面|插画|图像|照片)/u.test(text);
}
