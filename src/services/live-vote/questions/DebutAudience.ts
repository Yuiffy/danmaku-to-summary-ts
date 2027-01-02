import type { DanmakuCue } from './DanmakuEvidence';
import { AudienceRanking, LiveQuestionConfig, publicQuestionText } from './QuestionPolicy';
import { dayMs, localDate } from './RecordingMedia';
import { RECORDING_READ_TIMEOUT_MS } from './QueryTiming';

type DebutEvent = NonNullable<LiveQuestionConfig['debutEvents']>[string];
export interface AudienceRead {
  from: number;
  until: number;
  budget: { files: number; bytes: number; deadline: number };
  visit(uid: string, at: number, cue: DanmakuCue, file: number): void;
}
type Scan = (roomId: string, roots: string[], input: AudienceRead) =>
  Promise<{ scanned: number; skipped: number; identified: number; limited: boolean }>;

/** Only an explicit local-audience question can open the event aggregate. Never resolve rooms from a title. */
export function debutQuestion(question: string, at: number) {
  const text = question.normalize('NFKC').replace(/\s+/gu, '');
  if (!/(?:新人|新主播|新成员|新来的).{0,10}(?:首播|初配信|出道)|(?:首播|初配信|出道).{0,10}新人/u.test(text) ||
      !/(?:本|这个?|咱们?|我们?|当前)的?(?:直播间|房间|房|这里|这边|家|观众|粉丝)|这里|这边|咱们|我们/u.test(text) ||
      !/多少|几人|几个|几位|谁|哪些|人数|排行|排名|前[几一二三四五\d]|最多|统计/u.test(text) ||
      !/去|跑|串门|串台|重合|交集|两边|看过|看了|围观|(?:人|观众)看[?。]?$|在.{0,12}首播.{0,6}发|弹幕.{0,5}(?:榜|排名|前|最多)/u.test(text) ||
      /明天|明晚|上周|上次|前天|前晚|去年|个月|最近|近\d+天|(?:直播间|房间)\d+|提到|说过|出现过/u.test(text)) return;
  const dates = text.match(/20\d\d-\d\d-\d\d/gu) || [];
  const yesterday = /昨晚|昨天|昨日/u.test(text);
  const today = /今晚|今天|今日/u.test(text);
  if (dates.length > 1 || today && yesterday || dates.length && (today || yesterday) ||
      !dates.length && /\d+月|\d+日|\d+号|\d{4}[-/年]/u.test(text)) return;
  const date = dates[0] || localDate(at - (yesterday ? dayMs : 0));
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return;
  const number = /([一二三四五六七八九十两\d]+)(?:个|位|名|场)?(?:新人|新主播|新成员|新来的)/u.exec(text.replace(date, ''))?.[1];
  const expected = !number ? undefined : /^\d+$/u.test(number) ? Number(number) : '一二三四五六七八'.indexOf(number.replace('两', '二')) + 1;
  return { date, expected };
}

function displayName(text: string | undefined): string {
  const name = publicQuestionText(text || '', 24).replace(/[^\p{L}\p{N}_-]/gu, '');
  return name && !/^(?:uid)?\d+$/iu.test(name) ? name : '匿名';
}

/** Match by UID in memory. Only the top display names and aggregate counts leave this function. */
async function countDebutAudience(date: string, event: DebutEvent, roomId: string, roots: string[], askedAt: number,
  scan: Scan, signal: AbortSignal) {
  const clock = (time: string) => Date.parse(date + 'T' + time + ':00+08:00');
  const from = clock(event.start), until = Math.min(askedAt + 1, clock(event.end));
  const budget = { files: 0, bytes: 0, deadline: Date.now() + RECORDING_READ_TIMEOUT_MS };
  const origin = new Map<string, { name?: string; at: number }>();
  const local = await scan(roomId, roots, {
    from: clock('18:00'), until: Math.min(askedAt + 1, clock('00:00') + dayMs), budget,
    visit(uid, at, { senderName: name }) {
      const prior = origin.get(uid);
      if (!prior || name && (!prior.name || at >= prior.at)) origin.set(uid, { name, at });
    }
  });
  signal.throwIfAborted();
  if (local.limited || Date.now() >= budget.deadline) return { issue: '本房弹幕档案读取不全' };
  if (!local.identified) return { issue: '本房缺可核对的发言记录' };
  const counts = new Map<string, { name: string; count: number; first: number }>();
  const targets = [];
  for (const [id, directories] of Object.entries(event.recordingRoots)) {
    if (Date.now() >= budget.deadline) return { issue: '弹幕档案读取不全' };
    const seen = new Map<string, { file: number; repeats: number; counted: number }>();
    const coverage = await scan(id, directories, { from, until, budget, visit(uid, at, cue, file) {
      const viewer = origin.get(uid);
      if (!viewer) return;
      // Overlapping reconnect files can contain the same message. Preserve actual repeats inside one file.
      const key = [uid, at, cue.messageType, cue.text].join('\0');
      const prior = seen.get(key) || { file, repeats: 0, counted: 0 };
      if (prior.file !== file) { prior.file = file; prior.repeats = 0; }
      if (++prior.repeats <= prior.counted) return;
      prior.counted = prior.repeats;
      seen.set(key, prior);
      const row = counts.get(uid) || { name: displayName(viewer.name || cue.senderName), count: 0, first: at };
      row.count++;
      row.first = Math.min(at, row.first);
      counts.set(uid, row);
    } });
    signal.throwIfAborted();
    targets.push(coverage);
  }
  const covered = targets.filter(target => target.identified > 0).length;
  if (covered !== targets.length) return { issue: '首播弹幕仅覆盖' + covered + '/' + targets.length + '间' };
  if (targets.some(t => t.limited) || Date.now() >= budget.deadline) return { issue: '弹幕档案读取不全' };
  const sorted = [...counts.values()].sort((a, b) => b.count - a.count || a.first - b.first || a.name.localeCompare(b.name));
  const ranking: AudienceRanking = {
    people: counts.size, messages: sorted.reduce((sum, row) => sum + row.count, 0),
    top: sorted.slice(0, 3).map(({ name, count }) => ({ name, count })),
    tied: sorted.length > 3 && sorted[2].count === sorted[3].count
  };
  return { ranking };
}

export interface DebutEvidence {
  kind: 'debut_audience';
  date: string;
  evidenceId: string;
  excerpt: string;
  ranking?: AudienceRanking;
}

export async function readDebutEvidence(config: LiveQuestionConfig, roomId: string, askedAt: number,
  query: NonNullable<ReturnType<typeof debutQuestion>>, scan: Scan, signal: AbortSignal): Promise<DebutEvidence> {
  const { date, expected } = query;
  const proof = { kind: 'debut_audience' as const, date, evidenceId: 'r' + roomId + '_debut' };
  const event = config.debutEvents?.[date];
  const rooms = event && Object.keys(event.recordingRoots);
  signal.throwIfAborted();
  if (!Object.hasOwn(config.recordingRoots, roomId) || !event || !rooms ||
      expected !== undefined && expected !== rooms.length || rooms.includes(roomId)) {
    return { ...proof, excerpt: '没有匹配该晚人数和房间的新人首播名单，无法统计。' };
  }
  if (askedAt < Date.parse(date + 'T' + event.start + ':00+08:00')) {
    return { ...proof, excerpt: '所问的新人首播时段还没开始，无法统计。' };
  }
  const { issue, ranking } = await countDebutAudience(date, event, roomId, config.recordingRoots[roomId],
    askedAt, scan, signal);
  if (!ranking) return { ...proof, excerpt: issue + '，不能确定总人数和排名。' };
  const time = new Date(Math.min(askedAt, Date.parse(date + 'T23:59:59+08:00')) + 28800000).toISOString().slice(11, 16);
  const excerpt = '本房18:00至' + time + '发言且在' + rooms.length + '间新人首播中至少一间（' + event.start + '至' + event.end +
    '，截至提问时）发言的去重观众' + ranking.people + '人，首播共发' + ranking.messages + '条弹幕（含SC）。' +
    (ranking.top.length ? '首播弹幕榜 ' + ranking.top.map(row => row.name + ' ' + row.count + '条').join('、') +
    (ranking.tied ? '，末位有并列' : '') + '。' : '') + '仅计发言，不含潜水，不推断先后。' +
    '首播房间' + rooms.join('、') + '。';
  return { ...proof, ranking, excerpt };
}
