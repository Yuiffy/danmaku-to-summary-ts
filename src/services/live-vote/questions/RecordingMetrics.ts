import { dayMs, localDate, MediaCoverage } from './RecordingMedia';
import { CountResult, CountRow } from './RecordingMetricIndex';
import { intervalSeconds } from './RecordingStats';

const period = /^(?:(今年|去年|20\d\d年)(?:(1[0-2]|0?[1-9])月)?|((?:最近|近)(?:[1-9]\d{0,2}天|一周|七天|两周)|本周|这周|上周|本月|这个月|上个月|上月|今天|昨天|前天))/u;
const midnight = (day: string) => Date.parse(day + 'T00:00:00+08:00');

function windowFor(match: RegExpExecArray, at: number) {
  const today = localDate(at), year = Number(today.slice(0, 4));
  const [label, y, m] = match;
  let fromDate = today, toDate = today;
  if (y) {
    const target = y === '今年' ? year : y === '去年' ? year - 1 : Number(y.slice(0, 4));
    fromDate = target + '-' + (m || '1').padStart(2, '0') + '-01';
    const last = localDate(Date.UTC(target, m ? Number(m) : 12, 0));
    if (last < today) toDate = last;
  } else if (label.startsWith('近') || label.startsWith('最近')) {
    const days = label.endsWith('两周') ? 14 : /一周|七天/u.test(label) ? 7 : Number(/\d+/u.exec(label)?.[0]);
    if (!days || days > 731) return;
    fromDate = localDate(midnight(today) - (days - 1) * dayMs);
  } else if (label.endsWith('周')) {
    const monday = midnight(today) - ((new Date(today).getUTCDay() + 6) % 7) * dayMs;
    fromDate = localDate(monday - (label === '上周' ? 7 : 0) * dayMs);
    if (label === '上周') toDate = localDate(monday - dayMs);
  } else if (label.endsWith('月')) {
    if (label.startsWith('上')) toDate = localDate(midnight(today.slice(0, 7) + '-01') - dayMs);
    fromDate = toDate.slice(0, 7) + '-01';
  } else if (label !== '今天') fromDate = toDate = localDate(midnight(today) - (label === '昨天' ? 1 : 2) * dayMs);
  return fromDate <= toDate && midnight(fromDate) < at ? { fromDate, toDate } : undefined;
}

/** @deprecated Compatibility parser only. Bot tool selection belongs to the model. */
export function metricPlan(question: string, askedAt: number, aliases: string[]) {
  if (!Number.isSafeInteger(askedAt) || askedAt <= 0 || askedAt > 4102444800000) return;
  let text = question.normalize('NFKC').toLowerCase().trim().replace(/^@鹿饼(?:shikamochi)?[\s,:]*/u, '')
    .replace(/\s+/gu, '').replace(/[?。!]+$/u, '').replace(/^(?:请问|帮我查一下|帮我统计一下)/u, '');
  const names = aliases.map(a => a.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')).filter(Boolean).sort((a, b) => b.length - a.length);
  const stripName = () => {
    const name = names.find(alias => text.startsWith(alias));
    if (name) text = text.slice(name.length).replace(/^的/u, '');
    return !!name;
  };
  const prefix = stripName();
  const match = period.exec(text);
  if (!match) return;
  const dates = windowFor(match, askedAt);
  if (!dates) return;
  text = text.slice(match[0].length).replace(/^的/u, '');
  const named = prefix || stripName();
  text = text.replace(/^(?:一共|总共|累计|总)/u, '').replace(/(?:呢|呀|啊)$/u, '');
  const peak = /^(?:哪天|哪一天)(?:(?:直播|播)(?:得|的|了)?最久|(?:直播|录播)时长最长|(?:弹幕|字幕)(?:数|条数)?最多)$/u.test(text);
  const mean = /^(?:日均|平均每天|每天平均)(?:直播|录播|播)(?:了)?(?:多久|时长|多少个?小时|多长时间)$/u.test(text);
  if (!peak && !mean && !/^(?:(?:直播|开播|播)(?:了)?(?:多久|多少个?小时|多长时间)|(?:直播|录播)(?:总)?时长(?:是多少|多少)?|(?:有|发了)?多少条(?:弹幕|字幕)|(?:弹幕|字幕)(?:总)?(?:条数|数|数量|量)(?:是多少|多少)?|(?:弹幕|字幕)(?:有|发了)?多少条)$/u.test(text)) return;
  const metric = text.includes('弹幕') ? 'danmaku' : text.includes('字幕') ? 'subtitle' : 'media';
  const input: MetricInput = { ...dates, metrics: [metric], terms: [], groupBy: 'total' };
  return { input, named, peak, mean };
}

/** @deprecated Compatibility parser only. */
export function simpleMetric(question: string, askedAt: number, aliases: string[]) {
  const plan = metricPlan(question, askedAt, aliases);
  return plan && !plan.peak && !plan.mean ? plan.input : undefined;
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
  description: '跨期统计首选。北京时间起止日期YYYY-MM-DD含首尾，最多731天、64组。media算录播覆盖时长、天数与日均；subtitle字幕、danmaku弹幕算索引文件数、天数、条数和terms各词字面次数(无词传[])。跨年按月查另给各年yearTotals。按月/周一/星期几等分组，给总计及单日峰值(并列给最早日和天数)。不能外推或当平台时长。',
  parameters: { type: 'object', additionalProperties: false, properties: {
    fromDate: { type: 'string' }, toDate: { type: 'string' }, groupBy: { type: 'string', enum: groups },
    metrics: { type: 'array', items: { type: 'string', enum: metrics }, minItems: 1, maxItems: 3 },
    terms: { type: 'array', items: { type: 'string' }, maxItems: 5 }
  }, required: ['fromDate', 'toDate', 'groupBy', 'metrics', 'terms'] } } };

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
  index?: CountResult) {
  function bucket() {
    return { intervals: [] as [number, number][], replaySeconds: 0, days: new Set<string>(), rows: [] as CountRow[] };
  }
  const total = bucket();
  const daily = new Map([...input.dates.keys()].map(date => [date, bucket()]));
  const bins = new Map([...input.dates.values()].map(key => [key, bucket()]));
  const years = new Map<string, ReturnType<typeof bucket>>();
  if (input.groupBy === 'month' && input.fromDate.slice(0, 4) !== localDate(input.until - 1).slice(0, 4)) {
    for (const month of bins.keys()) {
      const year = month.slice(0, 4);
      if (!years.has(year)) years.set(year, bucket());
    }
  }
  // Stopping early biases totals towards whichever drive was scanned first. Never cite that prefix.
  for (const [a, b] of media && !media.truncated ? media.intervals : []) {
    for (let t = Math.max(a, input.from); t < Math.min(b, input.until);) {
      const date = localDate(t), end = Math.min(b, input.until, midnight(date) + dayMs);
      for (const bin of [total, daily.get(date)!, bins.get(input.dates.get(date)!)!, years.get(date.slice(0, 4))]) {
        if (!bin) continue;
        bin.intervals.push([t / 1000, end / 1000]); bin.days.add(date);
      }
      t = end;
    }
  }
  for (const { date, seconds } of media && !media.truncated ? media.dayOnly || [] : []) {
    if (!input.dates.has(date)) continue;
    for (const bin of [total, daily.get(date), bins.get(input.dates.get(date)!), years.get(date.slice(0, 4))]) {
      if (!bin) continue;
      bin.replaySeconds += seconds;
      bin.days.add(date);
    }
  }
  for (const row of index && !index.limit ? index.rows : []) {
    const bin = bins.get(input.dates.get(row.date)!);
    if (bin) {
      bin.rows.push(row); total.rows.push(row); daily.get(row.date)!.rows.push(row);
      years.get(row.date.slice(0, 4))?.rows.push(row);
    }
  }
  function summarize(bin: ReturnType<typeof bucket>) {
    const seconds = intervalSeconds(bin.intervals, bin.replaySeconds);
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
  const throughQuestionTime = input.until < midnight(input.toDate) + dayMs;
  const hasGaps = Object.values(summary).includes(null) || !!(media && (media.skipped || media.offline || media.truncated)) ||
    !!(index && !index.complete);
  return { total: summary, dailyPeaks, groups: input.groupBy === 'total' ? [] : [...bins].map(([period, bin]) => ({ period, ...summarize(bin) })),
    ...(years.size > 0 && { yearTotals: [...years].map(([year, bin]) => ({ year, ...summarize(bin) })) }),
    throughQuestionTime, hasGaps, limited: throughQuestionTime || hasGaps,
    ...(media && { mediaCoverage: { timed: media.intervals.length + (media.dayOnly?.length || 0), skipped: media.skipped, offline: media.offline,
      truncated: media.truncated, ...(media.truncated && { limit: media.limit, notice:
        '录播扫描未完成，时长已隐藏。按更短日期分段重新查询，不能将未扫描到的月份说成缺档或未播。' }) } }),
    ...(index && { indexAvailable: index.available, indexComplete: index.complete,
      ...(index.limit && { indexLimit: index.limit, indexNotice:
        '字幕或弹幕扫描未完成，计数已隐藏。请缩短日期分段重查，不能将未扫描的月份说成缺档或零条。' }) }) };
}
