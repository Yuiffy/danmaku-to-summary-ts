import { QuestionAnswer, QuestionClue, unsafeQuestionText } from './QuestionPolicy';
import type { SubtitleCue, SubtitleSource } from './SubtitleCorpus';

export interface ReactionWindow { fromDate: string; toDate: string; days: number }

/** Only recent record/count requests. Leave literal quotes, languages and other dates to planning. */
/** @deprecated Compatibility parser. The model now chooses the archive window. */
export function reactionWindow(question: string, askedAt: number): ReactionWindow | undefined {
  const q = question.normalize('NFKC').replace(/[\s,。!?]/gu, '').replace(/[“「"]([藏脏]话)[”」"]/gu, '$1');
  if (!/(?:藏话|脏话|髒話|赃话)/u.test(q) || !/记录|(?:几|多少)[次回句]|次数|统计|盘点|有哪些|说过哪些|列出/u.test(q) ||
      /藏语|藏文|西藏|方言|语言|翻译|字面|逐字|关键词|原样|弹幕.{0,10}(?:几条|多少条|出现)|[“”「」"]|我说|观众说|粉丝说|弹幕说|对比|比较|最早|首次|第一次/u.test(q)) return;
  const today = new Date(askedAt + 8 * 3600000).toISOString().slice(0, 10);
  const span = /(?:最近|近)(?:(\d{1,2})天|(一周|七天|两周))|本月|这个月|近期|最近|近来/u.exec(q);
  if (!span || /[年月周日号场]|今天|昨天|前天|小时|分钟|[一二三四五六七八九十两\d]+天|\d{4}/u.test(q.replace(span[0], ''))) return;
  const days = span[1] ? Number(span[1]) : span[0].endsWith('月') ? Number(today.slice(-2)) :
    span[2] && span[2] !== '两周' ? 7 : 14;
  if (!days || days > 31) return;
  return { days, toDate: today, fromDate: new Date(Date.parse(today) - (days - 1) * 86400000).toISOString().slice(0, 10) };
}

// Strong audience reactions only. Exclude requests, negations, retrospectives and other named subjects.
export function isSpeechReaction(text: string): boolean {
  const plain = text.normalize('NFKC').replace(/\[[^\]]{1,80}\]|[\s\p{P}~]/gu, '');
  if (/不|别|没|想|让|希望|可以|以前|昨天|上次|过|假如|如果|谁|他|她|我/u.test(plain)) return false;
  const reaction = plain.replace(/^(?:主播|小岁姐姐|小岁|岁己)?你?/u, '')
    .replace(/^(?:刚开播就|怎么|(?:对你.{1,5})?(?:竟然|居然)|又在|又|在|刚刚|还在)/u, '');
  return /^(?:(?:说|硕|讲|爆)[脏髒藏赃][话話]|(?:这么.{1,4})?[藏脏髒赃][话話]都说)[了啦啊呀哦喽咯诶哎捏耶]*$/u.test(reaction);
}

interface Alert<T> { file: T; index: number; seconds: number }
export function groupReactions<T extends SubtitleSource>(alerts: Alert<T>[], gapSeconds: number): Alert<T>[] {
  const last = new Map<T, number>();
  return [...alerts].sort((a, b) => a.seconds - b.seconds).filter(alert => {
    const prior = last.get(alert.file);
    last.set(alert.file, alert.seconds);
    return prior === undefined || alert.seconds - prior > gapSeconds;
  }).sort((a, b) => b.file.date!.localeCompare(a.file.date!) || b.file.file.localeCompare(a.file.file) || b.seconds - a.seconds);
}

/** A nearby lexical match is corroboration only, never speaker identification. */
export function nearbySpeech(rows: SubtitleCue[], seconds: number): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const cue = rows[i];
    if (cue.seconds > seconds || cue.seconds < seconds - 25) continue;
    if (/我[操艹草靠]|卧[槽草]|他妈(?!妈|说|是|在)|你妈的|去你大爷|傻[逼比]|狗屎|妈了个|操你/u.test(cue.text) &&
        !/说[脏藏]话|不能说|别说|弹幕说|你妈妈|他妈妈/u.test(cue.text) && !unsafeQuestionText(cue.text)) return i;
  }
  return -1;
}

export interface ReactionSummary<T> {
  scanned: number; coveredDays: number; skipped: number; alerts: number; groups: number; checked: number; paired: number;
  examples: { chat: T; subtitle?: T }[];
}

/** @deprecated Compatibility formatter. The model now summarizes the returned examples. */
export function reactionAnswer(window: ReactionWindow, result: ReactionSummary<QuestionClue>): QuestionAnswer {
  const { alerts, groups, paired, checked, examples, coveredDays, scanned, skipped } = result;
  const scope = `${window.fromDate}至${window.toDate}按录制日，读到${coveredDays}天${scanned}份弹幕，跳过${skipped}份，覆盖有限。`;
  if (!groups) return { answer: scope + '未找到“说藏话了”等明确提醒，不能据此判断没说过。',
    shortAnswer: `近${window.days}天可读弹幕未见明确提醒，资料不全` };
  const clues = examples.flatMap(e => e.subtitle ? [e.chat, e.subtitle] : [e.chat]).slice(0, 5);
  const times = examples.map(e => `${e.chat.date?.slice(5)} ${e.chat.time}${e.subtitle ? '（疑似字幕' + e.subtitle.time + '）' : ''}`);
  const short = `近${window.days}天可查弹幕提醒${groups}组，字幕疑似${paired}组`;
  const example = examples[0] ? `，例${examples[0].chat.date?.slice(5)} ${examples[0].chat.time}` : '';
  return { answer: scope + `“说藏话了/说脏话了”等提醒${alerts}条，同录制相邻30秒内合并为${groups}组。查到${checked}组前25秒内的字幕，其中${paired}组有疑似用语，不能认定是本人或实际次数。近期提醒（录播进度）：${times.join('、')}。`,
    shortAnswer: short.length + example.length <= 36 ? short + example : short + '，资料不全', clues };
}
