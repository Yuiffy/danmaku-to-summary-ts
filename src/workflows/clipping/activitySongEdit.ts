type Data = Record<string, any>;

/** An operator may request a narrower draft without asserting a complete performance. */
export function selectSongExcerpt(event: Data, edit: Data): Data {
  if (!event || event.kind !== 'song' || event.id !== edit.activityId || event.verification?.decision !== 'uncertain'
    || !String(edit.note || '').trim() || ![edit.start, edit.end].every(Number.isFinite)
    || edit.start < event.start || edit.end > event.end || edit.end <= edit.start
    || edit.start === event.start && edit.end === event.end) {
    throw new Error('Song excerpt requires a narrower unresolved song and explicit operator feedback');
  }
  return { ...event, start: edit.start, end: edit.end, performance: 'fragment', startObserved: false, endObserved: false,
    provisionalWindow: { start: edit.start, end: edit.end },
    operatorBoundaryEdit: { version: 1, method: 'operator_selected_excerpt', note: edit.note,
      sourceWindow: { start: event.start, end: event.end }, selectedWindow: { start: edit.start, end: edit.end },
      audioVisualReviewed: false, automaticBoundaryApproved: false },
    verification: { ...event.verification, decision: 'uncertain', reason: edit.note },
    reviewIssues: [...new Set([...(event.reviewIssues || []), 'media_verification_unconfirmed',
      'performance_boundary_provisional', 'operator_selected_excerpt_pending_review'])] };
}

/** Expand a pending song draft while preserving the original assessment. */
export function adjustSongBoundary(event: Data, edit: Data): Data {
  if (!event || event.kind !== 'song' || event.id !== edit.activityId || !String(edit.note || '').trim()
    || ![edit.start, edit.end].every(Number.isFinite) || edit.start < 0 || edit.start > event.start
    || edit.end < event.end || edit.start === event.start && edit.end === event.end) {
    throw new Error('Song expansion requires explicit feedback and an enclosing source window');
  }
  const head = event.start - edit.start, tail = edit.end - event.end;
  const intervals: { start: number; end: number }[] = event.verification?.audioIntervals || [];
  const covered = (start: number, end: number) => intervals.some(interval => interval.start <= start && interval.end >= end);
  const extended = tail > 0 || head > 30;
  if (extended && (event.verification?.decision !== 'uncertain' || head > 45 || tail > 45
    || head > 0 && !covered(edit.start, event.start) || tail > 0 && !covered(event.end, edit.end))) {
    throw new Error('Pending song expansion exceeds the independently sampled boundary context');
  }
  const method = extended ? 'operator_expanded_song_window' : 'operator_adjusted_start';
  return { ...event, start: edit.start, end: edit.end, startObserved: false, endObserved: false,
    provisionalWindow: { start: edit.start, end: edit.end },
    operatorBoundaryEdit: { version: 1, method, note: edit.note,
      sourceWindow: { start: event.start, end: event.end }, selectedWindow: { start: edit.start, end: edit.end },
      audioVisualReviewed: false, automaticBoundaryApproved: false },
    verification: { ...event.verification, decision: 'uncertain', reason: edit.note },
    reviewIssues: [...new Set([...(event.reviewIssues || []), 'media_verification_unconfirmed',
      'performance_boundary_provisional', `${method}_pending_review`])] };
}

export function adjustSongStart(event: Data, edit: Data): Data {
  if (!event || edit.end !== event.end || event.start - edit.start > 30) {
    throw new Error('Song start adjustment requires an explicit small earlier start and the existing end');
  }
  return adjustSongBoundary(event, edit);
}
