import { dayMs, localDate, MediaCoverage } from './RecordingMedia';
import { CountRow } from './RecordingMetricIndex';
import { intervalSeconds } from './RecordingStats';

/** Only unambiguous totals bypass the model. Leave topic filters and comparisons intact. */
export function simpleMetric(question: string, askedAt: number, aliases: string[]) {
  let text = question.normalize('NFKC').toLowerCase().replace(/[\s?。]/gu, '');
  for (const alias of [...aliases].sort((a, b) => b.length - a.length)) {
    const name = alias.normalize('NFKC').toLowerCase();
    if (name && text.includes(name)) { text = text.replace(name, ''); break; }
  }
  const match = /^(今年|去年|本月|这个月|上个月|上月|今天|昨天|20\d\d年)(?:的)?(?:一共|总共|累计|总)?((?:直播|开播|播)(?:了)?(?:多久|多少小时|多长时间)|(?:直播|录播)(?:总)?时长(?:是多少|多少)?|(?:有)?多少条(?:弹幕|字幕)|(?:弹幕|字幕)(?:总)?数(?:是多少|多少)?)$/u.exec(text);
  if (!match) return;
  const today = localDate(askedAt), year = Number(today.slice(0, 4));
  let fromDate = today, toDate = today;
  if (match[1].endsWith('年')) {
    const y = match[1] === '今年' ? year : match[1] === '去年' ? year - 1 : Number(match[1].slice(0, 4));
    if (y > year) return;
    fromDate = y + '-01-01';
    if (y < year) toDate = y + '-12-31';
  } else if (match[1].endsWith('月')) {
    if (match[1].startsWith('上')) toDate = localDate(midnight(today.slice(0, 7) + '-01') - dayMs);
    fromDate = toDate.slice(0, 7) + '-01';
  } else if (match[1] === '昨天') fromDate = toDate = localDate(midnight(today) - dayMs);
  const metric = text.includes('弹幕') ? 'danmaku' : text.includes('字幕') ? 'subtitle' : 'media';
  return { fromDate, toDate, metrics: [metric], terms: [], groupBy: 'total' } satisfies MetricInput;
}

export interface MetricResult {
  rooms: Array<ReturnType<typeof summarizeMetrics> & { roomId: string; roomName: string; evidenceId?: string }>;
  limited: boolean;
}

const groups = ['total', 'day', 'week', 'month', 'year', 'weekday'] as const;
const metrics = ['media', 'subtitle', 'danmaku'] as const;
export interface MetricInput {
  fromDate: string; toDate: string; groupBy: typeof groups[number]; metrics: typeof metrics[number][]; terms: string[];
}
export const metricTool = { type: 'function', function: { name: 'recording_metrics', strict: true,
  description: '跨期统计首选。北京时间起止日期YYYY-MM-DD含首尾，最多731天、64组。media算录播覆盖时长、天数与日均；subtitle字幕、danmaku弹幕算索引文件数、天数、条数和terms各词字面次数(无词传[])。按月/周一/星期几等分组，给总计及单日峰值(并列给最早日和天数)。不能外推或当平台时长。',
  parameters: { type: 'object', additionalProperties: false, properties: {
    fromDate: { type: 'string' }, toDate: { type: 'string' }, groupBy: { type: 'string', enum: groups },
    metrics: { type: 'array', items: { type: 'string', enum: metrics }, minItems: 1, maxItems: 3 },
    terms: { type: 'array', items: { type: 'string' }, maxItems: 5 }
  }, required: ['fromDate', 'toDate', 'groupBy', 'metrics', 'terms'] } } };

const midnight = (date: string) => Date.parse(date + 'T00:00:00+08:00');
function group(date: string, by: MetricInput['groupBy']) {
  const weekday = (new Date(date).getUTCDay() + 6) % 7;
  switch (by) {
    case 'week': return localDate(midnight(date) - weekday * dayMs);
    case 'weekday': return '周' + '一二三四五六日'[weekday];
    case 'month': return date.slice(0, 7);
    case 'year': return date.slice(0, 4);
    case 'day': return date;
    case 'total': return 'total';
  }
}

export function parseMetrics(args: unknown, askedAt: number) {
  const v = args as MetricInput;
  const valid = (s: string) => typeof s === 'string' && /^20\d\d-\d\d-\d\d$/u.test(s) && Number.isFinite(midnight(s)) && localDate(midnight(s)) === s;
  if (!v || Object.keys(v).sort().join() !== 'fromDate,groupBy,metrics,terms,toDate' || !valid(v.fromDate) || !valid(v.toDate) ||
      v.fromDate > v.toDate || midnight(v.fromDate) >= askedAt || midnight(v.toDate) - midnight(v.fromDate) > 730 * dayMs ||
      !groups.includes(v.groupBy) || !Array.isArray(v.metrics) || !v.metrics.length || v.metrics.length > 3 ||
      v.metrics.some(m => !metrics.includes(m)) || !Array.isArray(v.terms) || v.terms.length > 5 ||
      v.terms.some(t => typeof t !== 'string' || !t.trim() || t.length > 40 || /[\p{Cc}\p{Cf}]/u.test(t)) ||
      v.terms.length && v.metrics.every(m => m === 'media')) throw new Error('Invalid metrics');
  const from = midnight(v.fromDate), until = Math.min(askedAt, midnight(v.toDate) + dayMs);
  const dates = new Map<string, string>();
  for (let t = from; t < until; t += dayMs) dates.set(localDate(t), group(localDate(t), v.groupBy));
  if (new Set(dates.values()).size > 64) throw new Error('Use coarser grouping');
  return { ...v, from, until, dates, terms: [...new Set(v.terms.map(t => t.normalize('NFKC').trim().toLowerCase()))] };
}

export function timeLabel(seconds: number) {
  return Math.floor(seconds / 3600) + '小时' + Math.floor(seconds % 3600 / 60) + '分' + seconds % 60 + '秒';
}

export function summarizeMetrics(input: ReturnType<typeof parseMetrics>, media?: MediaCoverage,
  index?: { rows: CountRow[]; available: boolean; complete: boolean }) {
  function bucket() {
    return { intervals: [] as [number, number][], days: new Set<string>(), rows: [] as CountRow[] };
  }
  const total = bucket();
  const daily = new Map([...input.dates.keys()].map(date => [date, bucket()]));
  const bins = new Map([...input.dates.values()].map(key => [key, bucket()]));
  for (const [a, b] of media?.intervals || []) {
    for (let t = Math.max(a, input.from); t < Math.min(b, input.until);) {
      const date = localDate(t), end = Math.min(b, input.until, midnight(date) + dayMs);
      for (const bin of [total, daily.get(date)!, bins.get(input.dates.get(date)!)!]) {
        bin.intervals.push([t / 1000, end / 1000]); bin.days.add(date);
      }
      t = end;
    }
  }
  for (const row of index?.rows || []) {
    const bin = bins.get(input.dates.get(row.date)!);
    if (bin) { bin.rows.push(row); total.rows.push(row); daily.get(row.date)!.rows.push(row); }
  }
  function summarize(bin: ReturnType<typeof bucket>) {
    const seconds = intervalSeconds(bin.intervals);
    const counts = (kind: CountRow['kind']) => {
      const rows = bin.rows.filter(r => r.kind === kind);
      if (!rows.length) return null;
      return { files: rows.length, days: new Set(rows.map(r => r.date)).size, cues: rows.reduce((n, r) => n + r.cues, 0),
        occurrences: input.terms.map((_, i) => rows.reduce((n, r) => n + r.counts[i], 0)) };
    };
    return {
      ...(media && { media: seconds === null ? null : { seconds, duration: timeLabel(seconds), days: bin.days.size,
        meanSecondsPerCoveredDay: Math.round(seconds / bin.days.size) } }),
      ...(input.metrics.includes('subtitle') && { subtitle: counts('subtitle') }),
      ...(input.metrics.includes('danmaku') && { danmaku: counts('danmaku') })
    };
  }
  const summary = summarize(total);
  const days = [...daily].map(([date, bin]) => ({ date, ...summarize(bin) }));
  function peak(select: (day: typeof days[number]) => number | undefined) {
    let best: { date: string; value: number; tiedDays: number } | null = null;
    for (const day of days) {
      const value = select(day);
      if (value === undefined) continue;
      if (!best || value > best.value) best = { date: day.date, value, tiedDays: 1 };
      else if (value === best.value) best.tiedDays++;
    }
    return best;
  }
  const peakCounts = (kind: CountRow['kind']) => ({
    cues: peak(day => day[kind]?.cues),
    occurrences: input.terms.map((_, i) => peak(day => day[kind]?.occurrences[i]))
  });
  const dailyPeaks = {
    ...(media && { mediaSeconds: peak(day => day.media?.seconds) }),
    ...(summary.subtitle && { subtitle: peakCounts('subtitle') }),
    ...(summary.danmaku && { danmaku: peakCounts('danmaku') })
  };
  return { total: summary, dailyPeaks, groups: input.groupBy === 'total' ? [] : [...bins].map(([period, bin]) => ({ period, ...summarize(bin) })),
    limited: input.until < midnight(input.toDate) + dayMs || Object.values(summary).includes(null) ||
      !!(media && (media.skipped || media.offline || media.truncated)) || !!(index && !index.complete),
    ...(media && { mediaCoverage: { timed: media.intervals.length, skipped: media.skipped, offline: media.offline, truncated: media.truncated } }),
    ...(index && { indexAvailable: index.available, indexComplete: index.complete }) };
}
