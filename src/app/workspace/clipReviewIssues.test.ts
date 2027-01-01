import { clipIssuePreview, clipIssueText } from './clipReviewIssues';

test('deferred clips explain why there is no render without suggesting approval', () => {
  const reminder = '投稿文案待生成或核对，请在投稿前确认';
  const held = 'selection_rejected:editorial_deferred';
  expect(clipIssuePreview([reminder, held])).toBe('候选已保留，本轮未制作普通成片');
  expect(clipIssueText(held)).toBe(clipIssuePreview([held]));
  expect(clipIssueText('selection_rejected:topic_repair_lost_known_continuation')).toContain('核对原片结尾');
  expect(clipIssuePreview(['主播要求别切', reminder, held])).toBe('主播要求别切');
  expect(clipIssuePreview([reminder])).toBe(reminder);
  expect(clipIssueText('selection_rejected:unknown')).toBe('selection_rejected:unknown');
  expect(clipIssuePreview([])).toBe('');
});
