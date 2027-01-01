const reasons = new Map([
  ['editorial_deferred', '候选已保留，本轮未制作普通成片'],
  ['detail_generation_failed', '自动细编未完成，已保留候选供核对'],
  ['missing_selected_candidate_detail', '模型漏回细编结果，已保留初选范围'],
  ['detail_not_selected', '本轮未细编，已保留初选范围'],
  ['topic_needs_more_context', '话题可能缺少上下文，请核对原片'],
  ['topic_repair_lost_known_continuation', '修边未包含后续回应，请核对原片结尾'],
  ['topic_boundary_incomplete', '话题开头或结尾可能不完整，请核对原片'],
  ['unverified_topic_continuation', '话题结尾尚未确认，请核对后续原话'],
  ['public_copy_evidence_dropped', '文案引用的内容未完整落在候选范围内']
]);

export function clipIssueText(issue: string) {
  const prefix = 'selection_rejected:';
  return issue.startsWith(prefix) ? reasons.get(issue.slice(prefix.length)) ?? issue : issue;
}

/** Keep safety and processing warnings first. Only replace the generic copy reminder. */
export function clipIssuePreview(issues: string[]) {
  const first = issues[0];
  if (!first) return '';
  if (first === '投稿文案待生成或核对，请在投稿前确认' && issues[1]?.startsWith('selection_rejected:')) {
    return clipIssueText(issues[1]);
  }
  return clipIssueText(first);
}
