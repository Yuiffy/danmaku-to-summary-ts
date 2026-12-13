import { adjustSongBoundary, adjustSongStart, selectSongExcerpt } from './activitySongEdit';

const event = { id: 'song', kind: 'song', start: 100, end: 1500, performance: 'full',
  verification: { decision: 'uncertain', nativeListening: { path: 'bound.json', sha256: 'original' } },
  reviewIssues: ['start_boundary_unconfirmed'] };

test('operator selection narrows a draft while preserving evidence and uncertainty', () => {
  const result = selectSongExcerpt(event, { activityId: 'song', start: 1150, end: 1490, note: '只保留最后一次演唱' });
  expect(result).toMatchObject({ start: 1150, end: 1490, performance: 'fragment', startObserved: false, endObserved: false,
    provisionalWindow: { start: 1150, end: 1490 }, verification: { decision: 'uncertain', nativeListening: event.verification.nativeListening },
    operatorBoundaryEdit: { automaticBoundaryApproved: false, sourceWindow: { start: 100, end: 1500 } } });
  expect(result.reviewIssues).toContain('media_verification_unconfirmed');
  expect(event.start).toBe(100);
});

test.each([
  { start: 99, end: 1490 }, { start: 1150, end: 1501 }, { start: 1200, end: 1100 },
  { start: NaN, end: 1490 }, { start: 100, end: 1500 }, { activityId: 'other', start: 1150, end: 1490 },
  { start: 1150, end: 1490, note: '' }
])('rejects expansion, invalid scope and missing feedback: %j', override => {
  expect(() => selectSongExcerpt(event, { activityId: 'song', start: 1150, end: 1490, note: 'feedback', ...override })).toThrow();
});

test('does not reopen independently confirmed songs', () => {
  expect(() => selectSongExcerpt({ ...event, verification: { decision: 'keep' } },
    { activityId: 'song', start: 1150, end: 1490, note: 'feedback' })).toThrow();
});

test('operator can move a confirmed song start slightly earlier for a pending revision', () => {
  const result = adjustSongStart({ ...event, verification: { decision: 'keep' } },
    { activityId: 'song', start: 80, end: 1500, note: '保留正式开唱前的连续啦啦啦和前奏' });
  expect(result).toMatchObject({ start: 80, end: 1500, verification: { decision: 'uncertain' },
    operatorBoundaryEdit: { method: 'operator_adjusted_start', sourceWindow: { start: 100, end: 1500 } } });
});

test('operator may expand both ends of an unresolved song within sampled audio', () => {
  const sampled = { ...event, verification: { ...event.verification,
    audioIntervals: [{ start: 55, end: 120 }, { start: 1490, end: 1520 }] } };
  const edit = { activityId: 'song', start: 58, end: 1515, note: '保留前奏和尾奏' };
  expect(adjustSongBoundary(sampled, edit)).toMatchObject({ start: 58, end: 1515,
    verification: { decision: 'uncertain' }, operatorBoundaryEdit: {
      method: 'operator_expanded_song_window', automaticBoundaryApproved: false } });
  expect(() => adjustSongBoundary(sampled, { ...edit, end: 1521 })).toThrow('sampled boundary context');
  expect(() => adjustSongBoundary(sampled, { ...edit, start: 54 })).toThrow('sampled boundary context');
});
