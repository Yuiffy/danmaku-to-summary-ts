import type { QQReadTool } from './QQKnowledge';
import type { QQConfig, QQRequest } from './QQPolicy';
import type { QQState } from './QQState';
import type { QQVideoQueue } from './QQVideoQueue';
import { QQ_IMAGE_LIMITS, qqImageLimits, qqImageQuota } from './QQImagePolicy';
import { qqMediaOperator } from './QQMediaAccess';
import { qqResetStatus } from './QQReset';

function quotaNews(images: QQConfig['images'], now: number) {
  if (!images?.enabled) return '生图功能未开启。';
  const limits = qqImageLimits(now, images);
  const notice = images.autoResetBonus ? images.resetNotice : undefined;
  const { fresh, scheduled, doubled } = qqResetStatus(now, notice);
  const time = (at: number) => new Date(at + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
  const lines = ['今日生图上限（北京时间）' + (doubled ? ' · 临时双倍' : ''),
    '普通成员每人每天' + limits.userDailyLimit + '次，滚动5小时' + limits.userWindowImages + '次，所有群合计每天' + images.dailyLimit + '次。',
    '鹿饼每天零点重置日计数，滚动次数不清零。'];
  if (!images.autoResetBonus) lines.push('未开启自动调整。');
  else if (!fresh) lines.push('暂时无法获取重置消息，按常规额度执行。');
  else {
    lines.push(scheduled ? 'Codex 重置预告：预计 ' + time(scheduled) + '，具体时间以实际重置为准。' +
      (doubled ? '重置或预告到期后恢复常规上限。' : '预计重置前24小时开启双倍。') : '暂无新的 Codex 重置预告。');
    if (notice?.latest) lines.push('上次重置消息：' + time(notice.latest) + '。');
    lines.push('来源：TiboSay 转述 Tibo，更新于 ' + time(notice!.checked) + '。');
  }
  return lines.join('\n');
}

export type QQQuotaQuery = 'policy' | 'self' | 'member';

export function qqQuotaTool(read: (query: QQQuotaQuery) => Promise<string | undefined>): QQReadTool {
  return {
    name: 'read_media_quota',
    description: '查询鹿饼实时生图和视频额度，直接回复。policy 查今天额度如何、上限、翻倍、重置预告；self 查我还能画几张、视频剩余和恢复时间；member 查其他成员剩余，必须由本条消息真实艾特。不得传身份。',
    parameters: { type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', enum: ['policy', 'self', 'member'] } } },
    async execute(args) {
      const query = (args as { query?: unknown } | null)?.query;
      if (query !== 'policy' && query !== 'self' && query !== 'member') throw new Error('Invalid quota query');
      return read(query);
    }
  };
}

export async function qqMediaQuota(request: QQRequest, config: Pick<QQConfig, 'images' | 'mediaOperators'>,
  state: Pick<QQState, 'users' | 'images'>, videos: Pick<QQVideoQueue, 'quota'> | undefined, now: number, signal: AbortSignal, query: QQQuotaQuery) {
  if (request.scope !== 'group') return;
  if (query === 'policy') return quotaNews(config.images, now);
  const target = query === 'member' ? request.quotaTarget : undefined;
  if (query === 'member' && !target) return '请用 QQ 的 @ 功能选择一位群成员。';
  const other = target && target !== request.user;
  if (other && !qqMediaOperator(config, request.user)) return '只有鹿饼运营者可以查询其他成员的额度。你可以发“查额度”查询自己的。';
  const subject = other ? { ...request, user: target } : request;
  const lines = [(other ? '该成员' : '你') + '的剩余额度（剩余/上限）'];
  const left = (used: number, limit: number) => `${Math.max(0, limit - used)}/${limit}`;
  const counts = (daily: number, dayLimit: number, window: number, windowLimit: number) =>
    `今日 ${left(daily, dayLimit)}，近5小时 ${left(window, windowLimit)}`;
  const retry = (at: number, global: boolean) => {
    const time = new Date(at + 8 * 3600000).toISOString().slice(5, 19).replace('T', ' ');
    return `。${global ? '全局限额，' : ''}${time} 后可再试`;
  };
  if (config.images?.enabled) {
    const user = state.users[subject.user] || { count: 0, starts: [] };
    const operator = qqMediaOperator(config, subject.user);
    const limit = qqImageQuota(now, config.images, user, state, operator);
    const window = (user.imageStarts || []).filter(at => now - at < QQ_IMAGE_LIMITS.userWindowMs).length;
    const limits = qqImageLimits(now, config.images, operator);
    lines.push('生图：' + counts(user.images || 0, limits.userDailyLimit, window, limits.userWindowImages) +
      (limit ? retry(limit.retryAt, limit.reason === 'global_daily') : ''));
  }
  if (videos) {
    try {
      const { daily, window, active, limits, retryAt, limitReason } = await videos.quota(subject, signal);
      lines.push('视频：' + counts(daily, limits.userDailyLimit, window, limits.userWindowLimit) +
        `，空闲名额 ${left(active, limits.maxActive)}` + (active >= limits.maxActive ? '。有未完成任务' :
          retryAt ? retry(retryAt, limitReason === 'global_daily' || limitReason === 'interval') : ''));
    } catch {
      signal.throwIfAborted();
      lines.push('视频额度暂时查不到，请稍后再试。');
    }
  }
  if (lines.length === 1) return '生图和视频功能均未开启。';
  lines.push('两项分开计次，每天北京时间零点重置，近5小时滚动计算。生图和视频正式入队后失败也计次。');
  return lines.join('\n');
}
