import { basename } from 'node:path';
import type { Evidence } from './packet';
import { round } from './files';

export type Range = [number, number];
export interface Cut {
  clipId: number;
  keep: Range[];
}
export type Cue = [number, number, string];
export interface Beat {
  start: number;
  end: number;
  reason: string;
}
const ms = (n: number) => Number.isFinite(n) && n >= 0 && n === round(n);

/** Source seconds are absolute. Everything in a scene, including its annotations, uses the final clock. */
export function timeline(e: Evidence, cut: Cut) {
  if (cut.clipId !== e.clipId || !Array.isArray(cut.keep) || !cut.keep.length || cut.keep.length > 32)
    throw Error('需要本条原片编号与 1–32 个原录播留段');
  const w = e.sourceWindow;
  let cursor = 0;
  const spans = cut.keep.map((s, i) => {
    if (
      !Array.isArray(s) ||
      s.length !== 2 ||
      !s.every(ms) ||
      s[0] < w.start - (e.padding?.before ?? 30) - 0.001 ||
      s[1] > w.end + (e.padding?.after ?? 60) + 0.001 ||
      (i && s[0] < cut.keep[i - 1][1]) ||
      round(s[1] - s[0]) < 0.35
    )
      throw Error('留段 ' + (i + 1) + ' 应在取证范围内按原秒递增，最短 350ms');
    const at = cursor;
    cursor = round(cursor + s[1] - s[0]);
    return { start: s[0], end: s[1], at, until: cursor };
  });
  if (!spans.some((s) => s.end > w.start && s.start < w.end) || cursor < 0.6 || cursor > 300) {
    throw Error('需保留原题材，单源工具支持 0.6–300 秒成片');
  }
  const start = spans[0].start,
    end = spans[spans.length - 1].end,
    sourceDuration = round(end - start);
  const timeline = {
    version: 1,
    keep: spans.map((s) => ({ start: round(s.start - start), end: round(s.end - start), speed: 1 })),
    sourceDuration,
    duration: cursor,
    removedSeconds: round(sourceDuration - cursor)
  };
  const editorial = {
    version: 1,
    mode: 'editorial',
    sourceId: basename(e.source.mediaPath),
    sourceWindow: { start, end },
    keep: spans.map((s) => ({ start: s.start, end: s.end })),
    removed: spans
      .slice(1)
      .flatMap((s, i) =>
        spans[i].end === s.start ? [] : [{ start: spans[i].end, end: s.start, reason: 'editorial_redundancy' }]
      )
  };
  return { timeline, editorial, spans };
}
export type Mapping = ReturnType<typeof timeline>;

export function project(e: Evidence, m: Mapping) {
  const w = e.sourceWindow;
  // The ordinary version may contain hand-corrected words. Use the recording only outside its window.
  const speech = [
    ...e.speech.map((c) => ({ ...c, start: round(w.start + c.start), end: Math.min(w.end, round(w.start + c.end)) })),
    ...e.context.filter((c) => c.end <= w.start || c.start >= w.end)
  ].sort((a, b) => a.start - b.start);
  const partial = new Set(
    e.context
      .filter((c) => (c.start < w.start && c.end > w.start) || (c.start < w.end && c.end > w.end))
      .map((c) => c.id)
  );
  const cues: Cue[] = [];
  for (const s of m.spans)
    for (const c of speech) {
      if (c.end <= s.start || c.start >= s.end) continue;
      if (c.start < s.start || c.end > s.end) partial.add(c.id);
      cues.push([
        round(s.at + Math.max(c.start, s.start) - s.start),
        round(s.at + Math.min(c.end, s.end) - s.start),
        c.text
      ]);
    }
  return {
    cues,
    checkBoundaries: [...partial],
    duration: m.timeline.duration,
    spans: m.spans,
    review: '字幕仅供起稿，检查切断的句子和片外上下文，核听修正后再填 cues。'
  };
}

export function validateCues(cues: Cue[], duration: number) {
  if (!Array.isArray(cues) || !cues.length) throw Error('需要核听后的成片字幕 cues');
  return cues.map((c, i) => {
    if (
      !Array.isArray(c) ||
      c.length !== 3 ||
      !ms(c[0]) ||
      !ms(c[1]) ||
      c[1] <= c[0] ||
      c[1] > duration ||
      (i && c[0] < cues[i - 1][1]) ||
      typeof c[2] !== 'string' ||
      !c[2].trim() ||
      /[{}\r\n\\]|-->/u.test(c[2])
    )
      throw Error('字幕 S' + (i + 1) + ' 时间、重叠或文字异常');
    return { id: 'S' + (i + 1), start: c[0], end: c[1], text: c[2] };
  });
}

export function frameList(m: Mapping, shots: Beat[]) {
  if (!Array.isArray(shots) || !shots.length || shots.length > 24) throw Error('需要 1–24 个分镜');
  return shots.flatMap((shot, i) => {
    if (
      !ms(shot.start) ||
      !ms(shot.end) ||
      round(shot.end - shot.start) < 0.6 ||
      shot.end > m.timeline.duration ||
      (i && shots[i - 1].end > shot.start)
    )
      throw Error('分镜 M' + (i + 1) + ' 时间无效，按成片秒排序');
    return [shot.start + 0.05, (shot.start + shot.end) / 2, shot.end - 0.05].map((p, j) => {
      const t = round(p),
        s = m.spans.find((row) => t >= row.at && t < row.until)!;
      return { id: 'M' + (i + 1) + 'F' + j, at: t, source: round(s.start + t - s.at) };
    });
  });
}
