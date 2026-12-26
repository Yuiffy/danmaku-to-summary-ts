import type { QuestionAnswer } from './QuestionPolicy';
import type { QuestionEvidence } from './RecordingEvidence';
import { metricPlan, timeLabel } from './RecordingMetrics';

/** @deprecated Compatibility export only. Bots use model-selected reads and model-written replies. */
export async function answerMetric(plan: NonNullable<ReturnType<typeof metricPlan>>,
  evidence: Pick<QuestionEvidence, 'metrics' | 'clue' | 'citation'>, signal: AbortSignal): Promise<QuestionAnswer> {
  signal.throwIfAborted();
  const { input } = plan;
  if (!evidence.metrics) throw new Error('Recording metrics unavailable');
  const result = await evidence.metrics(input);
  signal.throwIfAborted();
  const room = result.rooms.length === 1 ? result.rooms[0] : undefined;
  const id = room?.evidenceId, metric = input.metrics[0], value = room?.total[metric];
  if (!room || !id || !value) return { answer: '这段时间没有足够的可核实记录，无法统计。' };
  const label = metric === 'danmaku' ? '弹幕' : '字幕';
  const isMedia = metric === 'media';
  let summary = 'duration' in value ? '已核实录播覆盖' + value.duration : '索引内' + label + value.cues + '条';
  let detail = '', tie = '';
  if (plan.peak) {
    const peak = metric === 'media' ? room.dailyPeaks.mediaSeconds : room.dailyPeaks[metric]?.cues;
    if (!peak) return { answer: '没有可核实的单日统计。' };
    summary = peak.date + (isMedia ? '录播覆盖' + timeLabel(peak.value) : '索引内' + label + peak.value + '条');
    if (peak.tiedDays > 1) {
      tie = '，' + peak.tiedDays + '天并列';
      detail = '共' + peak.tiedDays + '天并列，列出最早一天。';
    }
  } else if (plan.mean && 'duration' in value) {
    summary = '有录播的日子日均覆盖' + timeLabel(value.meanSecondsPerCoveredDay);
  }
  const gaps = [], coverage = room.mediaCoverage;
  if (coverage?.skipped) gaps.push('跳过' + coverage.skipped + '份无法核实时长的文件');
  if (coverage?.offline) gaps.push('有目录无法读取');
  if (coverage?.truncated) gaps.push('扫描达到上限');
  if (room.indexComplete === false) gaps.push('索引覆盖不完整');
  const suffix = gaps.length ? '，资料不全' : result.limited ? '，截至提问时' : '';
  const short = summary + tie + suffix;
  const clue = evidence.clue(id);
  return { answer: room.roomName + '，' + input.fromDate + '至' + input.toDate + '，' + summary +
    '，覆盖' + value.days + '个自然日。' + detail + (gaps.length ? gaps.join('，') + '。' : result.limited ? '截至提问时。' : '') +
    (isMedia ? '重叠时段只算一次，平台实际直播时长可能不同。' : '按录制归档日统计。'),
    shortAnswer: Array.from(short).length <= 40 ? short : summary + suffix, source: evidence.citation(id), clues: clue ? [clue] : [] };
}
