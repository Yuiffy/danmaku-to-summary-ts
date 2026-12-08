import { coverReviewSummary } from './coverReview';

describe('coverReviewSummary', () => {
  it('reports passed only when the saved cover, public title text and final visuals all pass', () => {
    expect(coverReviewSummary({ qaResult: { status: 'passed', checks: { cover: true, title: true }, issues: [] },
      publicationReview: { status: 'passed', checks: { visuals: true }, issues: [] } })).toEqual({
      status: 'passed', label: '已通过', checks: { qaCover: true, qaTitle: true, finalVisuals: true }, issues: []
    });
  });

  it('keeps a failed check pending even when the other checks passed', () => {
    const result = coverReviewSummary({ qaResult: { status: 'failed', checks: { cover: false, title: true },
      issues: ['封面文字遮挡主体'] }, publicationReview: { status: 'passed', checks: { visuals: true }, issues: [] } });
    expect(result.status).toBe('pending');
    expect(result.issues).toEqual(['封面文字遮挡主体']);
  });

  it('treats an unresolved final review as pending and keeps only cover-related issues', () => {
    const result = coverReviewSummary({ qaResult: { status: 'passed', checks: { cover: true, title: true }, issues: [] },
      publicationReview: { status: 'needs_review', checks: { visuals: true },
        issues: ['final_cover_not_passed', '字幕时间轴待核', 'final_cover_not_passed'] } });
    expect(result.status).toBe('pending');
    expect(result.issues).toEqual(['final_cover_not_passed']);
  });

  it('reports unreviewed when no cover verdict has been saved', () => {
    expect(coverReviewSummary({})).toEqual({ status: 'unreviewed', label: '未复核', checks: {}, issues: [] });
    expect(coverReviewSummary({ qaResult: { status: 'pending', checks: {}, issues: [] } }).status).toBe('unreviewed');
  });
});
