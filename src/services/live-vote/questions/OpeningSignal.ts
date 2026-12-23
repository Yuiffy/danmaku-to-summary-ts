/** Relative to this recording. Neither level nor ASR density identifies a speaker. */
export function openingSignal(levels: number[], seconds: number, following: number[]) {
  const start = Math.round(seconds * 10);
  if (start < 0 || start + 20 > levels.length) return undefined;
  const peak = (index: number) => levels.slice(index, index + 20).sort((a, b) => a - b)[17];
  const level = peak(start);
  const neighbors = following.filter(time => time > seconds && time <= seconds + 12).length;
  const later = following.filter(time => time > seconds && time <= seconds + 90 && Math.round(time * 10) + 20 <= levels.length);
  const stronger = later.some(time => peak(Math.round(time * 10)) >= level + 10);
  return { p90Dbfs: Math.round(level), cuesNext12s: neighbors,
    ...(neighbors === 0 && stronger ? { weakIsolated: true } : {}) };
}
