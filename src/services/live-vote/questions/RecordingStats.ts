import { RECORDING_READ_TIMEOUT_MS } from './QueryTiming';
import { RECORDING_QUESTION_MODELS } from '../../../core/recordingQuestionModels';
import { parseRecordingCalendar, nextCalendarDate } from './RecordingCalendar';
import { openingSourceKey, openingSourcePriority, recordingClock } from './RecordingOpenings';
import type { SubtitleSource, SubtitleCue } from './SubtitleCorpus';

interface Input { fromDate: string; toDate: string; kind: 'subtitle' | 'danmaku'; terms: string[]; gapSeconds: number }
export const statsDescription = '按北京时间录制日期统计原字幕或弹幕，含首尾最多31天。terms传1至5个关键词分别排名，空数组统计全部条目和可核实的录制时长(仅字幕)。gapSeconds通常30。返回字面次数、相邻命中组、资料覆盖、每日分布与可展开例证。不能把命中组当真实事件。岁己单房间可选speech_reactions核查观众“说藏话/脏话”提醒，terms传[]，gapSeconds传30；非本人发言次数。';
export const investigation = '问给谁做了什么时，search_recordings用人名和动作对象分开的短词，kind=all；弹幕仅供定位，回同场字幕核实代词、否定及后续改口。问人名次数时同时统计全名和常见昵称，分列字面次数，核对同音词。问游戏进度另搜游戏特有地点、机制、敌人，区分实玩与回忆。即使只问直播时长或条数，也必须由你按问题选择统计工具和参数，读取结果后用自己的话回答，不得估算。跨期、日均、单日峰值、时长、条数和词频优先recording_metrics，按北京时间选完整日期范围和分组。跨年按月查用groupBy=month，年合计用yearTotals，勿手加各月。mediaCoverage.truncated时缩短日期分段补查，未扫完不能说缺档。时长取media.duration，重叠去重，只是录播覆盖；有录播日均用meanSecondsPerCoveredDay，单日峰值用dailyPeaks并说明并列。hasGaps时说明缺失原因，throughQuestionTime表示截至提问时，单独出现不代表缺资料。引用对应房间统计evidenceId，禁止用局部样本外推。问相邻组或例句用recording_stats；岁己近期“说藏话”提醒可选speech_reactions，近期未指定天数按近14天含今天。比较要同口径；分别说明覆盖、字面次数与相邻组。不同词可能重叠，不能相加。多个别名同查时引用matchedCues（至少一词命中的去重字幕条数），明确不是本人提及次数。核对read_context排除读弹幕、嘉宾、播放内容；证据不足说明已知部分。首次/上次按日期找场次，进度再查最后动作、结果；谈歌不算演唱，联动须有同场证据，原因须查前后文。';
export function parseStats(value: unknown): Input {
  const v = value as Input;
  if (!v || Object.keys(v).sort().join() !== 'fromDate,gapSeconds,kind,terms,toDate' ||
      !['subtitle', 'danmaku'].includes(v.kind) || !Number.isInteger(v.gapSeconds) || v.gapSeconds < 0 || v.gapSeconds > 300 ||
      !Array.isArray(v.terms) || v.terms.length > 5 || v.terms.some(t => typeof t !== 'string' || !t.trim() || t.length > 40 || /[\p{Cc}\p{Cf}]/u.test(t))) {
    throw new Error('Invalid recording stats');
  }
  parseRecordingCalendar({ fromDate: v.fromDate, toDate: v.toDate, dayBoundaryHour: 0 });
  return { ...v, terms: [...new Set(v.terms.map(t => t.normalize('NFKC').trim().toLowerCase()))] };
}

export function intervalSeconds(intervals: Array<[number, number]>, disjointSeconds = 0): number | null {
  if (!intervals.length && !disjointSeconds) return null;
  let end = -Infinity, total = disjointSeconds;
  for (const [a, b] of [...intervals].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, b - Math.max(end, a));
    end = Math.max(end, b);
  }
  return Math.round(total);
}

export async function recordingStats<T extends SubtitleSource, EvidenceHit>(v: Input, files: T[], read: (file: T) => Promise<SubtitleCue[]>,
  cite: (file: T, index: number) => EvidenceHit | undefined, check: () => void, limited: boolean, askedAt = Date.now(),
  duration?: (file: T) => Promise<number | undefined>,
  onMatch?: (file: T, index: number, cue: SubtitleCue) => void) {
  const intervals: Array<[number, number]> = [];
  const groups = new Map<string, T>();
  const today = new Date(askedAt + 28800000).toISOString().slice(0, 10);
  const days = new Map<string, { date: string; files: number; cues: number; counts: number[] }>();
  for (let date = v.fromDate; ; date = nextCalendarDate(date)) {
    days.set(date, { date, files: 0, cues: 0, counts: v.terms.map(() => 0) });
    if (date === v.toDate) break;
  }
  for (const f of files) {
    if (/\.live\.srt$/iu.test(f.file)) continue; // partial ASR often survives beside a differently named merged export
    if (!f.date || !days.has(f.date) || f.date > today) continue;
    const key = openingSourceKey(f) + ':' + (/_(\d+)_fix(?:\.speaker)?\.srt$/iu.exec(f.file)?.[1] || '1');
    const prior = groups.get(key);
    if (!prior || openingSourcePriority(f) < openingSourcePriority(prior)) groups.set(key, f);
  }
  const totals = v.terms.map(term => ({ term, occurrences: 0, clusters: 0, files: 0 }));
  const hits: EvidenceHit[] = [];
  const sessions = new Set<string>();
  let scanned = 0, skipped = 0, cues = 0, matchedCues = 0;
  const deadline = Date.now() + RECORDING_READ_TIMEOUT_MS;
  for (const f of groups.values()) {
    check();
    if (scanned + skipped >= 250 || Date.now() >= deadline) { limited = true; break; }
    const clock = recordingClock(f);
    const start = clock ? Date.parse(clock.slice(0, 3).join('-') + 'T' + clock.slice(3).join(':') + '+08:00') : NaN;
    if (start > askedAt || (!Number.isFinite(start) && f.date === today)) { skipped++; continue; }
    let rows: SubtitleCue[];
    try { rows = await read(f); } catch { check(); skipped++; continue; }
    if (!rows.length) { skipped++; continue; }
    const day = days.get(f.date!)!;
    const last = totals.map(() => -Infinity);
    let first = true;
    for (const [i, cue] of rows.entries()) {
      if (start + cue.seconds * 1000 > askedAt) { limited = true; continue; }
      const text = cue.text.normalize('NFKC').toLowerCase();
      let matched = false;
      let example = !totals.length && first;
      totals.forEach((item, j) => {
        const count = text.split(item.term).length - 1;
        if (!count) return;
        matched = true;
        if (!Number.isFinite(last[j])) item.files++;
        if (cue.seconds - last[j] > v.gapSeconds || cue.seconds < last[j]) { item.clusters++; example = true; }
        last[j] = cue.seconds;
        item.occurrences += count;
        day.counts[j] += count;
      });
      if (matched) { matchedCues++; onMatch?.(f, i, cue); }
      if (example && hits.length < 12) {
        const hit = cite(f, i);
        if (hit) hits.push(hit);
      }
      first = false; day.cues++; cues++;
    }
    if (first) { skipped++; continue; }
    if (duration && !totals.length && Number.isFinite(start) && v.kind === 'subtitle') {
      const seconds = await duration(f);
      if (seconds && start + seconds * 1000 <= askedAt && seconds >= rows[rows.length - 1].seconds - 2) {
        intervals.push([start / 1000, start / 1000 + seconds]);
      }
    }
    sessions.add(openingSourceKey(f)); scanned++; day.files++;
  }
  const weeks = new Map<string, { monday: string; cues: number; counts: number[] }>();
  for (const day of days.values()) {
    const monday = new Date(Date.parse(day.date) - ((new Date(day.date).getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
    const week = weeks.get(monday) || { monday, cues: 0, counts: v.terms.map(() => 0) };
    week.cues += day.cues;
    day.counts.forEach((n, i) => { week.counts[i] += n; });
    weeks.set(monday, week);
  }
  return { ...v, limited: limited || !scanned || skipped > 0 || v.toDate >= today, discovered: groups.size, scanned, skipped, matchedCues,
    recordingGroups: sessions.size, coveredDays: [...days.values()].filter(d => d.files).length, cues,
    ...(v.kind === 'subtitle' && !totals.length ? { recordedSeconds: intervalSeconds(intervals), timedFiles: intervals.length,
      durationNotice: '仅覆盖timedFiles份可核对录制起点与媒体时长的资料，重叠只算一次，非实际开播或游戏时长。' } : {}),
    weeks: [...weeks.values()], ranking: totals.sort((a, b) => b.occurrences - a.occurrences), hits, days: [...days.values()],
    notice: '仅统计已读归档文件，排除实时临时字幕，日期按录制归属日。counts按terms原顺序。副本按录制时钟去重，组内分段分别计词。无资料不等于未开播，录制组不等于直播场次，ASR不证明本人发言。' };
}

export function investigationModel(question: string, base: string): string {
  if (process.env.RECORDING_ASTRA === '0' || base !== RECORDING_QUESTION_MODELS.default) return base;
  const detail = /几次|几场|多少次|多少天|多久|最早|第一次|上次|最后一次|进度|提到|提过|哪天|排行|最多|统计|平均|同比|环比|累计|对比|分别/u;
  return detail.test(question) && /录播|主播|直播|弹幕|联动|提到|提过|开播|下播|唱过|上次.{0,10}玩|游戏|岁己|小岁|舰长/u.test(question)
    && !/生图|画图|生成视频|股价|股票|群聊/u.test(question) ? RECORDING_QUESTION_MODELS.investigation : base;
}

/** @deprecated Legacy formatting helper. Bot replies must come from a model turn after the read. */
export function verifiedCount(value: unknown, question: string) {
  const response = value as { rooms?: Array<{ kind: string; fromDate: string; toDate: string; scanned: number;
    ranking: Array<{ term: string; occurrences: number }>; hits: Array<{ evidenceId: string }> }> };
  const room = response?.rooms?.length === 1 ? response.rooms[0] : undefined;
  const count = room?.ranking?.length === 1 ? room.ranking[0] : undefined;
  if (!room || !count || !room.hits?.[0]?.evidenceId || !/字幕|弹幕/u.test(question) ||
      !/几次|多少次|次数/u.test(question) || !question.includes(room.kind === 'subtitle' ? '字幕' : '弹幕') ||
      !/^[\p{Script=Han}a-z0-9]{1,12}$/u.test(count.term) || !question.toLowerCase().includes(count.term) ||
      !Number.isSafeInteger(count.occurrences) || count.occurrences <= 0 || !Number.isSafeInteger(room.scanned) || room.scanned <= 0 ||
      ![room.fromDate, room.toDate].every(day => /^\d{4}-\d\d-\d\d$/u.test(day))) return undefined;
  const range = room.fromDate === room.toDate ? room.fromDate : room.fromDate + '至' + room.toDate;
  return { id: room.hits[0].evidenceId,
    answer: range + '已读' + room.scanned + '份' + (room.kind === 'subtitle' ? '字幕' : '弹幕') +
      '中，“' + count.term + '”字面出现' + count.occurrences + '次，仅限已读资料。' };
}
