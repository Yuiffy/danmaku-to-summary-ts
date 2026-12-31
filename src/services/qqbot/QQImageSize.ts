/** Bounded Sunburst canvas, with 16-pixel steps and ratios between 1:3 and 3:1. */
export function qqCanvasSize(width: number, height: number): string {
  if (width === height) return '1024x1024';
  const ratio = Math.max(width, height) / Math.min(width, height);
  const short = 16 * Math.round(96 / Math.min(3, ratio));
  return width > height ? '1536x' + short : short + 'x1536';
}

/** Only the user's request can override framing, never a generated tool instruction. */
export function qqRequestedCanvas(text: string): string | undefined {
  const value = text.normalize('NFKC');
  let direction: string | undefined, size: string | undefined;
  for (const match of value.matchAll(/(?<![\d.:])(\d{1,5})\s*([:x×比])\s*(\d{1,5})(?![\d:]|\.\d)|横版|横屏|横图|横向画幅|竖版|竖屏|竖图|竖向画幅|正方形|方图/giu)) {
    const before = value.slice(0, match.index);
    if (/(?:不要|不用|无需|别|取消|原图是|原图为)\s*(?:用|做成|生成|画成)?\s*$/u.test(before)) continue;
    if (!match[1]) {
      direction = match[0].startsWith('横') ? '1536x1024' : match[0].startsWith('竖') ? '1024x1536' : '1024x1024';
      continue;
    }
    const width = Number(match[1]), height = Number(match[3]);
    if (!width || !height) continue;
    // Avoid clock times and scores being interpreted as aspect ratios.
    if (match[2] === ':' || match[2] === '比') {
      if (/(?:时间|比分|钟表|时钟|显示|凌晨|下午|上午|晚上|中午)\s*$/u.test(before)) continue;
      if (Math.max(width, height) > 32 && !/(?:比例|画幅|尺寸|宽高比)\s*(?:为|是|[:=])?\s*$/u.test(before)) continue;
    }
    size = qqCanvasSize(width, height);
  }
  return size ?? direction;
}
