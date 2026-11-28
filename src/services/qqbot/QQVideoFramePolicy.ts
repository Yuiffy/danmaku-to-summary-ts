export type QQVideoFrame = { frame: number } | { timeMs: number } | { last: true } | { invalid: true };

export const QQ_VIDEO_FRAME_HELP = '请附上或引用一段MP4，并指定要取的画面，例如“提取第一帧”或“取00:05.500那一帧”。';
const digits = '零一二三四五六七八九';
const selector = /(?:(?:这(?:个|段))?(?:原视频|视频|原片)(?:里|中)?(?:的)?\s*)?(?:第\s*(?<ordinal>\d{1,8}|[零一二两三四五六七八九十百千万]{1,9})\s*帧|(?<edge>首帧|开头(?:的)?(?:第一帧|画面)|最后(?:的)?一帧|末帧|尾帧)|(?<![\d.:])(?:第\s*)?(?<time>(?:\d{1,3}:)?\d{1,4}:\d{2}(?:\.\d{1,3})?|\d{1,6}(?:\.\d{1,3})?\s*(?:秒|s\b))\s*(?:时|处)?\s*(?:的|那)?\s*(?:这一帧|一帧|帧|画面|截图))/gu;
const intent = /帧|截图/u;
const action = /提取|抽取|抽帧|截取|截图|获取|导出|发|给我|(?:截|取|用|选|拿|参考|以|把|将).{0,24}(?:帧|画面)|(?:帧|画面).{0,20}(?:参考|改|换|变|截|发|导出)/u;

function frameNumber(value: string): number {
  if (/^\d+$/u.test(value)) return Number(value);
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
  let total = 0, section = 0, digit = 0;
  for (const character of value) {
    if (character === '万') { total += (section + digit) * 10000; section = 0; digit = 0; }
    else if (units[character]) { section += (digit || 1) * units[character]; digit = 0; }
    else digit = character === '两' ? 2 : digits.indexOf(character);
  }
  return total + section + digit;
}

export function qqVideoFrameSelection(text: string): { frame?: QQVideoFrame; creativeText: string } {
  const value = text.normalize('NFKC');
  const own = value.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, match => ' '.repeat(match.length));
  if (!intent.test(own) || !action.test(own) ||
    /^(?:请问\s*)?(?:怎么|如何|为什么)|例如|比如|示例|(?:不要|别|不用|无需)\s*(?:提取|抽|截|取|用|参考|拿|选).{0,20}(?:帧|画面)/u.test(own)) {
    return { creativeText: value };
  }
  const matches = [...own.matchAll(selector)];
  if (!matches.length) {
    return /(?:抽帧|抽一帧|截一帧|取一帧|(?:提取|截取|抽取|获取|导出)\s*(?:视频的)?(?:一帧|某[一个]?帧))/u.test(own) ?
      { frame: { invalid: true }, creativeText: value } : { creativeText: value };
  }
  if (matches.length > 1) return { frame: { invalid: true }, creativeText: value };
  const match = matches[0], { ordinal, edge, time } = match.groups!;
  const creativeText = value.slice(0, match.index) + '该参考图' + value.slice(match.index + match[0].length);
  if (time) {
    const parts = time.replace(/\s*(?:秒|s)$/iu, '').split(':').map(Number);
    if (parts.slice(1).some(part => part >= 60)) return { frame: { invalid: true }, creativeText };
    return { frame: { timeMs: Math.round(parts.reduce((seconds, part) => seconds * 60 + part, 0) * 1000) }, creativeText };
  }
  if (edge && /最后|末|尾/u.test(edge)) return { frame: { last: true }, creativeText };
  const number = ordinal ? frameNumber(ordinal) : 1;
  return { frame: number > 0 && number <= 100000 ? { frame: number } : { invalid: true }, creativeText };
}

export function qqVideoFrameLabel(frame: Exclude<QQVideoFrame, { invalid: true }>): string {
  if ('last' in frame) return '最后一帧';
  return 'frame' in frame ? `第${frame.frame}帧` : `${frame.timeMs / 1000}秒处的画面`;
}
