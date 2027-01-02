import * as path from 'node:path';
import type { AdminClipStore } from './AdminClipStore';
import type { AdminJobs, CommandRunner } from './AdminJobs';
import type { PreUploadPeerCoverageGate } from './AdminPreUploadPeerCoverage';
import { AdminError } from './AdminFiles';
import { readDelivery } from './AdminPrecisionDelivery';
import { AdminFeedbackSession } from './AdminFeedbackSession';

const allowed = ['action', 'publishApproved', 'reviewed', 'revision', 'stamp', 'key', 'sourceKind', 'peerCoverageOverride'];
const conflict = (message: string) => new AdminError(message, 409);

/** A single persisted approval. No work on preview, no render, no planner and no original-ID fallback. */
export function publishDelivery(clips: AdminClipStore, jobs: AdminJobs, run: CommandRunner,
  gate: PreUploadPeerCoverageGate | undefined, id: string, body: any) {
  if (body?.action !== 'precision-publish' || body.publishApproved !== true || body.reviewed !== true
    || !['live_speech', 'recount', 'playback', 'audience'].includes(body.sourceKind)
    || (body.peerCoverageOverride !== undefined && typeof body.peerCoverageOverride !== 'boolean')
    || Object.keys(body).some(key => !allowed.includes(key))) throw new AdminError('请核对精切成片、文案和内容归属并明确授权投稿');
  if (jobs.hasActiveClipJob(id)) throw conflict('此编号正在处理，请稍后再试');
  const { revision, key, stamp, sourceKind } = body;
  const current = () => {
    const detail = clips.detail(id, 1, { busy: false });
    if (detail.revision !== revision || !key || detail.precision?.preview?.key !== key) throw conflict('原片或精切版本已变化，请刷新后重新核对');
    const result = readDelivery(clips, detail);
    if (result.delivery.blocked) throw conflict(result.delivery.blocked);
    if (result.delivery.stamp !== stamp) throw conflict('精切资料已变化，请重新核对');
    return result;
  };
  const initial = current();
  const target = initial.delivery.registeredId;
  if (target && jobs.hasActiveClipJob(String(target))) throw conflict('精切稿已有其他操作在处理');
  const override = body.peerCoverageOverride === true;
  if (override && !target) throw new AdminError('精切尚无同题核查结果');
  const note = '已核对无误，按现有成片投稿';
  const validate = () => {
    if (target !== current().delivery.registeredId) throw conflict('精切登记已变化，请刷新');
  };
  return jobs.submitOperation('precision-publish', id, { note, revision, edits: { key, stamp, sourceKind }, peerCoverageOverride: override },
    async (output, update) => {
      if (!target) {
        update({ phase: '正在核验精切工程并登记高清稿' });
        const ts = __filename.endsWith('.ts');
        const cli = path.resolve(__dirname, '../../tools/clipping/registerEdit' + (ts ? '.ts' : '.js'));
        const code = await run({ executable: 'node', action: 'register-edit', target: id,
          args: [...(ts ? ['-r', 'ts-node/register'] : []), cli, '--input', initial.metadata, '--apply'] }, output);
        if (code !== 0) throw conflict('精切登记失败，未投稿。请检查工程、字幕和封面');
      }
      const registered = current().delivery.registeredId;
      if (!registered || registered === Number(id) || (target && registered !== target)) throw conflict('未找到当前高清稿的独立登记，已停止');
      const clipId = String(registered);
      const check = () => {
        if (current().delivery.registeredId !== registered) throw conflict('精切登记与本次确认不一致');
      };
      const progress = (info: { phase?: string; plan?: Record<string, unknown> }) => update({
        ...info, plan: { ...info.plan, clipId }
      });
      progress({ phase: '核对精切字幕、封面及文案' });
      const session = new AdminFeedbackSession(clipId, note, clips.detail(clipId).revision,
        { sourceKind, title: initial.reviewTitle }, clips, run, output, progress, check, false, gate, override);
      await session.revise({}, true);
      await session.enqueue();
      return 0;
    }, validate);
}
