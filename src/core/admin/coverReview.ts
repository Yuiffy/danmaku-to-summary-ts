/**
 * Read-only projection of the existing AI review results for the rendered cover.
 * QA checks the cover image and public title text; the independent publication
 * review checks the cover together with its factual wording. Nothing here grants
 * approval or changes the review record.
 */
export type CoverReviewStatus = 'passed' | 'pending' | 'unreviewed';

export interface CoverReviewSummary {
  status: CoverReviewStatus;
  label: string;
  checks: { qaCover?: boolean; qaTitle?: boolean; finalVisuals?: boolean };
  issues: string[];
}

const coverIssue = /cover|封面|视觉|visuals|布局|遮挡|排版|可读/u;

export function coverReviewSummary(evidence: Record<string, any> = {}): CoverReviewSummary {
  const qa = evidence.qaResult;
  const publication = evidence.publicationReview;
  const checks: CoverReviewSummary['checks'] = {};
  if (typeof qa?.checks?.cover === 'boolean') checks.qaCover = qa.checks.cover;
  if (typeof qa?.checks?.title === 'boolean') checks.qaTitle = qa.checks.title;
  if (typeof publication?.checks?.visuals === 'boolean') checks.finalVisuals = publication.checks.visuals;
  const issues = [...new Set([...(Array.isArray(qa?.issues) ? qa.issues : []),
    ...(Array.isArray(publication?.issues) ? publication.issues : [])]
    .filter((issue): issue is string => typeof issue === 'string' && coverIssue.test(issue))
    .map(issue => issue.trim()).filter(Boolean))];
  const verdicts = Object.values(checks);
  const failed = verdicts.some(value => value === false)
    || qa?.status === 'failed' || publication?.status === 'needs_review'
    || publication?.status === 'rejected' || publication?.status === 'unavailable';
  const status: CoverReviewStatus = failed ? 'pending' : verdicts.length ? 'passed' : 'unreviewed';
  return { status, label: status === 'passed' ? '已通过' : status === 'pending' ? '待复核' : '未复核', checks, issues };
}
