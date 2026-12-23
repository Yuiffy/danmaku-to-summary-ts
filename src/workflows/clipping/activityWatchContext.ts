type Data = Record<string, any>;
const SWITCH_PADDING = 15;

// Use a possible new introduction or video selection only to locate evidence in the unheard middle.
function addVideoSwitchEvidence(event: Data, intervals: Data[], rows: Data[], remaining: number): Data[] {
  if (event.mediaKind !== 'video' || event.boundaryFeedback || event.end - event.start <= 180
    || intervals.length !== 2 || !(remaining > 0)) return intervals;
  const [opening, closing] = intervals;
  const switches: Data[] = [];
  const hints = rows.filter(row => row.source === 'audio_transcript' && row.start > opening.end && row.end < closing.start
    && row.end > row.start && row.end - row.start <= 30
    && /大家好[，,\s]*我是|(?:换|下|另)一[个条]视频|返回列表|(?:能不能|要不要|还是想)看这个|直接看最后几/u.test(row.text))
    .sort((a, b) => a.start - b.start);
  for (const row of hints) {
    const start = Math.max(opening.end, row.start - SWITCH_PADDING);
    const end = Math.min(closing.start, row.end + SWITCH_PADDING);
    if (start < (switches.at(-1)?.end ?? opening.end) || end - start > remaining) continue;
    switches.push({ start, end });
    remaining -= end - start;
    if (switches.length === 2) break;
  }
  return [opening, ...switches, closing];
}

/** Original opening/closing scenes distinguish playback from browsing or a pause. */
export function watchContextFrameTimes(event: Data, intervals: Data[]): number[] {
  const middle = (event.start + event.end) / 2;
  const outer = [middle, intervals[0].start, intervals[0].end - .01,
    intervals.at(-1)!.start, intervals.at(-1)!.end - .01];
  if (intervals.some(span => span.start <= event.start && span.end >= event.end)) outer.push(event.start, event.end);
  if (event.boundaryFeedback) return [...new Set([...outer, event.end,
    Math.max(event.start, event.boundaryFeedback.previousEnd - .25), intervals.at(-1)!.end - .25])];
  const later = intervals.filter(span => span.end > event.end + 90);
  if (event.mediaKind === 'video' && !later.length) {
    const switches = intervals.filter(span => span.start > event.start && span.end < event.end);
    for (const span of switches) outer.push(Math.min(span.start + SWITCH_PADDING, span.end - .01));
    if (switches.length) outer.push(switches[0].end - .01);
  }
  if (!later.length) return [...new Set(outer)];
  const first = later[0], last = later.at(-1)!;
  return [...new Set([...outer, Math.max(event.end, first.start), (last.start + last.end) / 2])];
}

/** Mixed subtitles locate extra evidence, never establish an approved boundary. */
export function watchContextIntervals(event: Data, intervals: Data[], rows: Data[], duration: number,
  activities: Data[] = [], maxAudioSeconds = 0): Data[] {
  if (event.kind !== 'watch' || intervals.length !== 2) return intervals;
  const previousEnd = activities.filter(e => e.id !== event.id && e.end <= event.start)
    .reduce((end, e) => Math.max(end, e.end), 0);
  intervals = [{ ...intervals[0], start: Math.max(previousEnd, Math.min(intervals[0].start, event.start - 90)) }, intervals[1]];
  if (event.boundaryFeedback) intervals = [intervals[0], { ...intervals[1],
    start: Math.max(event.start, Math.min(intervals[1].start, event.end - 45)) }];
  const next = activities.filter(e => e.id !== event.id && e.start > event.end)
    .reduce((end, e) => Math.min(end, e.start), duration);
  const limit = Math.min(duration, next, event.end + 900);
  const transitions = rows.filter(row => row.source === 'audio_transcript' && row.start > intervals[1].end
    && row.end <= limit && /看完了|结束了|没有彩蛋|没(?:有)?彩蛋|下一个看|接下来.{0,8}看|现在.{0,8}搜|先看.{0,8}预告|不看了|私下.{0,8}看/u.test(row.text))
    .sort((a, b) => a.start - b.start);
  const spans = intervals.map(span => ({ ...span }));
  // Two short transition windows at most; keep the rough ending for comparison.
  for (const row of transitions) {
    if (spans.some(span => row.start >= span.start && row.end <= span.end)) continue;
    if (spans.length >= 4) break;
    spans.push({ start: Math.max(intervals[1].start, row.start - 30), end: Math.min(limit, row.end + 45) });
  }
  const merged: Data[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push(span);
  }
  // A short video can finish in the gap between two 15-second inner windows.
  // Decode its full bounded enclosure rather than leaving that transition unheard.
  const seconds = merged.reduce((total, span) => total + span.end - span.start, 0);
  const innerGap = merged.findIndex((span, index) => index > 0 && merged[index - 1].end >= event.start
    && span.start <= event.end);
  if (event.end - event.start <= 180 && innerGap > 0
    && seconds + merged[innerGap].start - merged[innerGap - 1].end <= maxAudioSeconds) {
    return [...merged.slice(0, innerGap - 1), { start: merged[innerGap - 1].start, end: merged[innerGap].end },
      ...merged.slice(innerGap + 1)];
  }
  return addVideoSwitchEvidence(event, merged, rows, maxAudioSeconds - seconds);
}

/** Rendering cannot resolve an explicitly unconfirmed watching enclosure. */
export function assertWatchBoundaries(events: Data[]): void {
  const held = events.filter(event => event.kind === 'watch' && (event.verification?.decision === 'uncertain'
    || (event.reviewIssues || []).some((issue: string) => ['media_verification_unconfirmed', 'watch_boundary_provisional',
      'overlapping_activity'].includes(issue))));
  if (held.length) throw new Error(`Viewing boundaries remain unresolved before rendering: ${held.map(e => `${e.id}: ${e.verification?.reason || 'incomplete context'}`).join('; ')}`);
}
