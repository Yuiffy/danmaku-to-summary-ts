import type { QQConfig, QQRequest } from './QQPolicy';
import type { QQState } from './QQState';
import type { QQVideoQueue } from './QQVideoQueue';
import { QQ_IMAGE_LIMITS, qqImageQuota } from './QQImagePolicy';
import { QQ_MEDIA_OPERATOR_LIMITS, qqMediaOperator } from './QQMediaAccess';

export async function qqMediaQuota(request: QQRequest, config: Pick<QQConfig, 'images' | 'mediaOperators'>,
  state: Pick<QQState, 'users' | 'images'>, videos: Pick<QQVideoQueue, 'quota'> | undefined, now: number, signal: AbortSignal) {
  if (request.scope !== 'group' || !/^(?:请|帮我)?(?:查(?:询|看|一下)?|看看)?(?:我的?)?(?:生图|图片|视频)?(?:剩余)?额度(?:查询|还剩多少|还有多少|怎么算的?)?[?？!！。]?$/u.test(request.text.replace(/\s/gu, ''))) return;
  const lines = ['你的剩余额度（剩余/上限）'];
  const left = (used: number, limit: number) => `${Math.max(0, limit - used)}/${limit}`;
  const counts = (daily: number, dayLimit: number, window: number, windowLimit: number) =>
    `今日 ${left(daily, dayLimit)}，近5小时 ${left(window, windowLimit)}`;
  const retry = (at: number, global: boolean) => {
    const time = new Date(at + 8 * 3600000).toISOString().slice(5, 19).replace('T', ' ');
    return `。${global ? '全局限额，' : ''}${time} 后可再试`;
  };
  if (config.images?.enabled) {
    const user = state.users[request.user] || { count: 0, starts: [] };
    const operator = qqMediaOperator(config, request.user);
    const limit = qqImageQuota(now, config.images, user, state, operator);
    const window = (user.imageStarts || []).filter(at => now - at < QQ_IMAGE_LIMITS.userWindowMs).length;
    lines.push('生图：' + counts(user.images || 0, operator ? QQ_MEDIA_OPERATOR_LIMITS.userDailyLimit : config.images.userDailyLimit,
      window, operator ? QQ_MEDIA_OPERATOR_LIMITS.userWindowImages : QQ_IMAGE_LIMITS.userWindowImages) +
      (limit ? retry(limit.retryAt, limit.reason === 'global_daily') : ''));
  }
  if (videos) {
    try {
      const { daily, window, active, limits, retryAt, limitReason } = await videos.quota(request, signal);
      lines.push('视频：' + counts(daily, limits.userDailyLimit, window, limits.userWindowLimit) +
        `，空闲名额 ${left(active, limits.maxActive)}` + (active >= limits.maxActive ? '。有未完成任务' :
          retryAt ? retry(retryAt, limitReason === 'global_daily' || limitReason === 'interval') : ''));
    } catch {
      signal.throwIfAborted();
      lines.push('视频额度暂时查不到，请稍后再试。');
    }
  }
  if (lines.length === 1) return '生图和视频功能均未开启。';
  lines.push('两项分开计次，每天北京时间零点重置，近5小时滚动计算。视频确认入队后失败也计次。');
  return lines.join('\n');
}
