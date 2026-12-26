// Leave room for model planning and synthesis on either side of a cold recording scan.
// Deadlines and AbortSignals are hard limits. The user-facing estimate is not a deadline.
export const RECORDING_READ_TIMEOUT_MS = 120_000;
export const QUESTION_TIMEOUT_MS = 180_000;
export const MODEL_CALL_TIMEOUT_MS = 90_000;

type QueryTopic = '录播时长' | '录播统计' | '字幕统计' | '弹幕统计' | '弹幕反应' | '历史录播' | '开场字幕' | '直播日历';
type QueryDates = readonly [string, string];
export type QueryNotice = { topic: QueryTopic; seconds: number; dates?: QueryDates };
export type QueryProgress = (notice: QueryNotice) => Promise<void>;

export function queryMessage({ topic, seconds, dates }: QueryNotice, maxChars = Infinity) {
  const estimate = `可能还需${seconds}秒`;
  if (dates?.every(date => /^20\d\d-\d\d-\d\d$/u.test(date))) {
    const period = dates[0] === dates[1] ? dates[0] : dates.join('至');
    const dated = `正在查询${period}的${topic}，${estimate}。`;
    if (Array.from(dated).length <= maxChars) return dated;
  }
  const detail = `正在查询${topic}，${estimate}。`;
  if (Array.from(detail).length <= maxChars) return detail;
  return Array.from(`查询中，约${seconds}秒`).slice(0, maxChars).join('');
}

/** Shared by all recording tools for one question. Only validated plans reach this boundary.
 * Never publish model-supplied keywords, room names, paths or raw question text here. */
export function recordingProgress(signal: AbortSignal, notify?: QueryProgress) {
  const started = Date.now();
  let sent = false;
  return async function readWithProgress<T>(topic: QueryTopic, estimate: number | undefined, read: () => Promise<T>,
    dates?: QueryDates): Promise<T> {
    signal.throwIfAborted();
    if (!notify || sent) return read();
    const report = async () => {
      if (sent || signal.aborted) return;
      sent = true;
      await notify({ topic, seconds: estimate ?? 15, ...(dates && { dates }) });
    };
    const delay = 8_000 - (Date.now() - started);
    if (estimate || delay <= 0) {
      await report();
      signal.throwIfAborted();
      return read();
    }

    // A small query can still hit a sleeping disk. Join any in-flight send before
    // returning to the model so its checkpoint/final reply can't race the receipt.
    let pending: Promise<void> | undefined;
    const timer = setTimeout(() => {
      pending = report();
      void pending.catch(() => {}); // observed in finally, even when the read fails
    }, delay);
    try { return await read(); }
    finally {
      clearTimeout(timer);
      if (pending) await pending;
      signal.throwIfAborted();
    }
  };
}
