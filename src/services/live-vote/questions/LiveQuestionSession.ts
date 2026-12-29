import { QueryProgress, queryMessage } from './QueryTiming';
import { VoteDanmaku } from '../VoteSession';
import {
  busyQuestionMessage, formatQuestionAnswerParts, LiveQuestionConfig, parseLiveQuestion,
  QuestionAnnounce, QuestionAnswerer, QuestionAuthorize, QuestionRecordWriter, QuestionRequest,
  QUESTION_LIMITS, receivedQuestionMessage, unsafeQuestionText, validateQuestionConfig
} from './QuestionPolicy';

interface ActiveQuestion {
  request: QuestionRequest;
  controller: AbortController;
  valid: boolean;
  isRoomCurrent: () => boolean;
}

/** One admission owner for the entire bot, shared by all rooms. No pending task queue. */
export class LiveQuestionSession {
  private active: ActiveQuestion | null = null;
  private work = Promise.resolve();
  private stopped = false;
  private lastStartedAt = -Infinity;
  private lastNoticeAt = -Infinity;
  private readonly users = new Map<string, number>();
  private readonly recent = new Map<string, { at: number; question: string; date: string }>();
  private readonly hourlyStarts: number[] = [];
  private readonly limits;

  constructor(private readonly config: LiveQuestionConfig, private readonly answer: QuestionAnswerer,
    private readonly announce: QuestionAnnounce, private readonly botUid?: string, private readonly maxChars = 40,
    private readonly authorize: QuestionAuthorize = () => false, private readonly record?: QuestionRecordWriter) {
    validateQuestionConfig(config);
    this.limits = Object.fromEntries(Object.entries(QUESTION_LIMITS).map(([key, value]) =>
      [key, config[key as keyof typeof QUESTION_LIMITS] ?? value])) as Record<keyof typeof QUESTION_LIMITS, number>;
  }

  ingest(message: VoteDanmaku, isRoomCurrent: () => boolean, now = Date.now()): boolean {
    const question = parseLiveQuestion(message.text);
    if (!this.config.enabled || this.stopped || question === null || !message.roomId || !isRoomCurrent() ||
        !/^[1-9]\d*$/u.test(message.uid) || message.uid === this.botUid || !this.authorize(message.roomId, message.uid) ||
        !Number.isFinite(message.sentAt) || Math.abs(now - message.sentAt) > 10000 ||
        !Object.prototype.hasOwnProperty.call(this.config.recordingRoots, message.roomId)) return false;
    const notice = (text: string) => {
      if (now - this.lastNoticeAt < this.limits.noticeCooldownMs) return;
      this.lastNoticeAt = now;
      this.announce(message.roomId!, text, () => !this.stopped && isRoomCurrent());
    };
    if (this.active) {
      notice(busyQuestionMessage(this.active.request.question, this.maxChars));
      return true;
    }
    if (!question) {
      notice('鹿饼在：聊天、查历史、总结最近5分钟。');
      return true;
    }
    if (unsafeQuestionText(question)) {
      notice('只查直播内容，请问录像相关问题。');
      return true;
    }
    while (this.hourlyStarts.length && now - this.hourlyStarts[0] >= 3600000) this.hourlyStarts.shift();
    for (const [uid, at] of this.users) if (now - at >= this.limits.userCooldownMs) this.users.delete(uid);
    // Trusted configuration grants frequency exemption only after authorization and scope checks.
    const unlimited = this.config.unlimitedUids?.includes(message.uid) === true;
    if (!unlimited && (now - this.lastStartedAt < this.limits.globalCooldownMs ||
        now - (this.users.get(message.uid) ?? -Infinity) < this.limits.userCooldownMs ||
        this.hourlyStarts.length >= this.limits.maxQuestionsPerHour)) {
      notice('查询频率较高，请稍后再问。');
      return true;
    }
    const key = message.roomId + ':' + message.uid;
    for (const [id, entry] of this.recent) if (now - entry.at >= 300000 || now < entry.at) this.recent.delete(id);
    const previous = this.recent.get(key);
    this.recent.delete(key);
    const followUp = previous && /^(?:那|还有|然后|所以|再问)|也(?:是|会|要|吃|喝|喜欢|爱|不)|一样吗|呢[?？]?$/u.test(question);
    const task: ActiveQuestion = {
      request: { roomId: message.roomId, uid: message.uid, question, askedAt: now },
      controller: new AbortController(), valid: true, isRoomCurrent
    };
    this.active = task; // Acquire synchronously before invoking asynchronous adapters.
    if (!unlimited) {
      this.lastStartedAt = now;
      this.users.set(message.uid, now);
      this.hourlyStarts.push(now);
    }
    const current = () => !this.stopped && task.valid && task.isRoomCurrent();
    let notified = false;
    const started = Date.now();
    const progress: QueryProgress = async notice => {
      if (notified || !current() || this.active !== task ||
          Date.now() - started + notice.seconds * 1000 >= this.limits.timeoutMs) return;
      notified = true;
      await this.announce(task.request.roomId, queryMessage(notice, this.maxChars), () => current() && this.active === task);
    };
    this.announce(task.request.roomId, receivedQuestionMessage(question, this.maxChars), () => current() && !notified);
    const timeout = setTimeout(() => {
      if (current()) this.announce(task.request.roomId, '这次查询超时了，请稍后再问。', () => !this.stopped && task.isRoomCurrent());
      task.valid = false;
      task.controller.abort();
    }, this.limits.timeoutMs);
    this.work = Promise.resolve().then(() => {
      if (!current()) return null;
      // Keep the hint out of the publication request and its idempotency key.
      return this.answer(followUp ? { ...task.request, previousRecording: {
        question: previous.question, date: previous.date
      } } : task.request, task.controller.signal, progress);
    }).then(async result => {
      if (!result || !current()) return;
      clearTimeout(timeout);
      const source = result.source;
      if (source?.kind === 'subtitle' && source.date && (!source.roomId || source.roomId === message.roomId)) {
        this.recent.set(key, { at: now, question, date: source.date });
        if (this.recent.size > 100) this.recent.delete(this.recent.keys().next().value!);
      }
      for (const part of formatQuestionAnswerParts(result, this.maxChars)) {
        if (!current()) break;
        this.announce(task.request.roomId, part, current);
      }
      if (this.record) {
        try { await this.record({ request: task.request, result }, task.controller.signal, current); }
        catch { console.error('Question evidence record was not confirmed; no automatic resend.'); }
      }
    }).catch(() => {
      if (current()) this.announce(task.request.roomId, '查询暂时失败了，请稍后再问。', current);
    }).finally(() => {
      clearTimeout(timeout);
      // Keep the lease until aborted work really settles, even for an uncooperative adapter.
      if (this.active === task) this.active = null;
    });
    return true;
  }

  cancelRoom(roomId: string): void {
    for (const key of this.recent.keys()) if (key.startsWith(roomId + ':')) this.recent.delete(key);
    if (this.active?.request.roomId !== roomId) return;
    this.active.valid = false;
    this.active.controller.abort();
  }

  disconnect(): void {
    this.recent.clear();
    if (this.active) this.cancelRoom(this.active.request.roomId);
  }

  stop(): void { this.stopped = true; this.disconnect(); }
  flush(): Promise<void> { return this.work; }
}
