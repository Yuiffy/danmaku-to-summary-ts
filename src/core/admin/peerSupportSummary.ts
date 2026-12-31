interface Match { bvid?: string; status?: string }

const pending = ['covered', 'same_event_unconfirmed', 'subtitle_unavailable', 'read_failed'];
export function peerMatchPriority(match: Match): number {
  const index = pending.indexOf(match?.status || '');
  return index < 0 ? pending.length : index;
}

/** A reviewed override covers only possible substitutes, not unrelated search results. */
export function reviewablePeerIds(decision?: { peer?: Match; matches?: Match[] }): string[] {
  const matches = Array.isArray(decision?.matches) ? decision.matches : [];
  const leads = matches.filter(row => !row?.status || pending.includes(row.status)).map(row => row?.bvid);
  return [...new Set([decision?.peer?.bvid, ...leads]
    .filter((value): value is string => typeof value === 'string' && /^BV[a-zA-Z0-9]{10}$/u.test(value)))];
}

/** Show only the actions that actually have receipts, including ambiguous writes. */
export function peerSupportSummary(support: unknown): string {
  const row = support as { reason?: string; status?: string; actions?: Record<string, string> } | undefined;
  const status: Record<string, string> = {
    confirmed: '已确认', already_done: '此前已完成', deferred_quota: '限频暂缓', externally_changed: '状态已变化',
    unavailable: '不可用', unknown_no_replay: '结果未知，未重试'
  };
  const parts = Object.entries({ like: '点赞', favorite: '收藏', repost: '转发' }).flatMap(([action, label]) => {
    const value = row?.actions?.[action];
    return value ? [label + (status[value] || '未确认')] : [];
  });
  if (parts.length) return parts.join(' · ');
  if (row?.status === 'disabled') return '本次未启用互动';
  return typeof row?.reason === 'string' && row.reason.trim() ? row.reason : '暂无已确认的互动回执';
}
