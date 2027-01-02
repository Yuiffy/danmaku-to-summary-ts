import { publishDelivery } from './AdminPrecisionPublish';
import { AdminJob } from '../../core/admin/contracts';
import { AdminClipStore } from './AdminClipStore';
import { AdminJobs, CommandRunner } from './AdminJobs';
import { AdminError } from './AdminFiles';
import { AdminFeedbackSession } from './AdminFeedbackSession';
import { FeedbackAgentRunner } from './AdminFeedbackAgent';
import { ACTIVITY_TITLE_EVIDENCE_ERROR, directActivityPublicNamePlan, feedbackPrompt, FeedbackPlan, FeedbackPlanner, isUnchangedReview, missingFeedbackFields, parseFeedbackPlan } from './AdminFeedbackPolicy';
import { PreUploadPeerCoverageGate, requirePeerClearance } from './AdminPreUploadPeerCoverage';
import { clipCommand } from './AdminCommandPolicy';

/** One saved operator intent; all media/review/queue mutations remain with the existing CLIs. */
export class AdminFeedback {
  constructor(private readonly clips: AdminClipStore, private readonly jobs: AdminJobs,
    private readonly run: CommandRunner, private readonly plan: FeedbackPlanner, private readonly agent?: FeedbackAgentRunner,
    private readonly directFeedback = true, private readonly peerCoverageGate?: PreUploadPeerCoverageGate) {}

  publishPrecision(id: string, body: unknown): AdminJob {
    return publishDelivery(this.clips, this.jobs, this.run, this.peerCoverageGate, id, body);
  }

  submitPrecision(id: string, body: any): AdminJob {
    const command = clipCommand(id, body);
    if (command.action !== 'precision') throw new AdminError('只支持精切');
    const validate = () => {
      const detail = this.clips.detail(id);
      if (detail.category !== 'clip' || detail.revision !== body.revision) throw new AdminError('切片已变化，请刷新后再精切', 409);
      this.assertEditable(id);
    };
    validate();
    const override = body.peerCoverageOverride === true;
    return this.jobs.submitOperation(command.action, id, { note: body.note, revision: body.revision, peerCoverageOverride: override },
      async (output, update) => {
        await requirePeerClearance({ clips: this.clips, gate: this.peerCoverageGate, id, checkpoint: 'precision',
          output, update, validate, note: body.note, override });
        update({ phase: '正在精切并检查成片' });
        return this.run(command, output);
      }, validate);
  }

  submit(id: string, body: any): AdminJob {
    if (body.publishApproved !== true) throw new AdminError('请明确授权修改完成后投稿');
    if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > 1000 || body.note.includes('\0')) throw new AdminError('请填写修改意见（最多 1000 字）');
    const note = body.note.trim(), revision = body.revision;
    if (body.peerCoverageOverride !== undefined && typeof body.peerCoverageOverride !== 'boolean') {
      throw new AdminError('同题二次放行标记无效');
    }
    const peerCoverageOverride = body.peerCoverageOverride === true;
    const validate = () => {
      if (this.clips.detail(id).revision !== revision) throw new AdminError('视频或审核内容已变化，请刷新后再提交', 409);
      this.assertEditable(id);
    };
    validate();
    const edits: Record<string, unknown> = {};
    for (const key of ['title', 'description', 'coverText']) if (body[key] !== undefined) {
      if (typeof body[key] !== 'string' || !body[key].trim() || body[key].length > (key === 'description' ? 10000 : 300)) throw new AdminError(`修改后的 ${key} 无效`);
      edits[key] = body[key];
    }
    if (body.tags !== undefined) {
      if (this.clips.detail(id).category !== 'clip') throw new AdminError('完整包标签请使用专用包装流程');
      if (typeof body.tags !== 'string' || body.tags.length > 1000 || body.tags.includes('\0')) throw new AdminError('修改后的 tags 无效');
      const tags: string[] = Array.from(new Set<string>(body.tags.split(/[,，、;；\r\n]+/u).map((value: string) => value.trim()).filter(Boolean)));
      if (!tags.length || tags.some(tag => tag.length > 100) || tags.length > 10) throw new AdminError('请填写 1 至 10 个有效标签，多个标签用逗号分隔');
      edits.tags = tags;
    }
    if (body.sourceKind) {
      if (!['live_speech', 'recount', 'playback', 'audience'].includes(body.sourceKind)) throw new AdminError('内容归属无效');
      edits.sourceKind = body.sourceKind;
    }
    const previous = this.jobs.latest('feedback-publish', id);
    if (previous && ['queued', 'running'].includes(previous.status)) {
      if (previous.note !== note || JSON.stringify(previous.edits || {}) !== JSON.stringify(edits)
        || previous.peerCoverageOverride !== peerCoverageOverride) throw new AdminError('此切片正在处理已有意见，请等处理结束后再补充', 409);
      return structuredClone(previous);
    }
    return this.jobs.submitOperation('feedback-publish', id, { note, revision, edits, peerCoverageOverride, titleChoice: body.titleChoice },
      (output, update) => this.execute(id, note, revision, edits, output, update, previous, peerCoverageOverride), validate);
  }

  /** Reuse the same execution within an already serialized candidate-promotion job. */
  async execute(id: string, note: string, revision: string, edits: Record<string, unknown>,
    output: (chunk: string) => void, update: (value: Pick<AdminJob, 'phase' | 'plan'>) => void,
    resumeFrom?: AdminJob, peerCoverageOverride = false): Promise<number> {
      const validate = () => {
        if (this.clips.detail(id).revision !== revision) throw new AdminError('视频或审核内容已变化，请刷新后再提交', 409);
        this.assertEditable(id);
      };
      validate();
      const initial = this.clips.feedbackDetail(id);
      if (initial.category !== 'clip' && Object.keys(edits).length) throw new AdminError('完整包文案修改需要专用包装流程；意见已保存，未入队');
      const directPublicName = directActivityPublicNamePlan(initial, note);
      const unchangedReview = !Object.keys(edits).length && isUnchangedReview(note);
      const publishCurrent = this.directFeedback && /^(?:投|投稿)[。.!！]?$/u.test(note)
        && !missingFeedbackFields(edits, initial, true).length;
      const session = new AdminFeedbackSession(id, note, revision, edits, this.clips, this.run, output, update,
        () => this.assertEditable(id), this.directFeedback, this.peerCoverageGate, peerCoverageOverride);
      if (publishCurrent && initial.category === 'activity' && initial.evidence.kind === 'songs'
        && initial.evidence.activities?.some((event: any) => (typeof event.name !== 'string' || !event.name.trim())
          && !initial.evidence.existingActivityTitles?.some((item: any) => item.activityId === event.id && item.name?.trim()))) {
        await session.identifySongs(undefined, true);
        await session.revise({ useIdentifiedSongNames: true });
        await session.enqueue();
        return 0;
      }
      if (resumeFrom && ['failed', 'interrupted'].includes(resumeFrom.status) && resumeFrom.note === note
        && resumeFrom.plan && initial.category === 'clip') {
        if (session.resumeReviewed(resumeFrom.plan as FeedbackPlan)) {
          await session.enqueue();
          return 0;
        }
      }
      if (this.agent && !unchangedReview && !publishCurrent && !directPublicName) {
        await this.agent(session, initial, edits, (phase, detail) => { update({ phase }); output(`\n${phase}${detail ? `：${detail}` : ''}\n`); });
        return 0;
      }
      let plan: FeedbackPlan = directPublicName || {};
      if (!unchangedReview && !publishCurrent && !directPublicName) {
        update({ phase: '正在理解修改意见' });
        const raw = await this.plan(feedbackPrompt(initial, note, edits));
        validate(); // Also catch edits made while the model was planning.
        try { plan = parseFeedbackPlan(raw, initial, note); }
        catch (error) {
          if (initial.category !== 'activity' || !(error instanceof AdminError) || error.message !== ACTIVITY_TITLE_EVIDENCE_ERROR) throw error;
          update({ phase: '正在核对作品名称的原文引用' });
          output('\n名称引用未通过校验，正在按原文修正计划。\n');
          const repaired = await this.plan(`${feedbackPrompt(initial, note, edits)}\n上一份名称计划未执行，原文引用校验失败：${error.message}。仅使用对应活动附近 titleContext 的真实 index 和逐字 sourceAlias；已有正确名称不用重改。上一份无效答复：${JSON.stringify(raw)}`);
          validate(); plan = parseFeedbackPlan(repaired, initial, note);
        }
        const missing = missingFeedbackFields({ ...plan, ...edits }, initial, this.directFeedback);
        if (missing.length) {
          update({ phase: '正在补齐修改计划', plan: { ...plan } });
          const repaired = await this.plan(`${feedbackPrompt(initial, note, edits)}\n上一份计划缺少执行必需字段：${missing.join('；')}。回查已提供的完整上下文补齐，不借机更换用户看点。上一份计划：${JSON.stringify(plan)}`);
          validate(); plan = parseFeedbackPlan(repaired, initial, note);
          if (missingFeedbackFields({ ...plan, ...edits }, initial, this.directFeedback).length) throw new AdminError('修改计划缺少执行必需字段；意见已保存，未入队');
        }
      }
      Object.assign(plan, edits);
      update({ plan: { ...plan, ...(unchangedReview ? { reviewMode: 'human' } : {}) } });
      if (plan.blockedReason) throw new AdminError(plan.blockedReason);
      await session.revise(plan, unchangedReview);
      await session.enqueue();
      return 0;
  }

  private assertEditable(id: string): void {
    const clip = this.clips.record(id);
    if (clip.status === 'uploaded' || clip.uploadState?.bvid) throw new AdminError('已投稿视频不能再次入队');
    if (clip.editorialExclusion) throw new AdminError('此切片已排除，不能投稿');
    if (this.clips.hasActiveUpload(id)) throw new AdminError('此切片已在投稿队列，由现有 worker 处理');
  }
}
