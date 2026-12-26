import type { QuestionCorpus } from './QuestionCorpus';

type Metrics = Awaited<ReturnType<QuestionCorpus['metrics']>>;
type Stats = Awaited<ReturnType<QuestionCorpus['stats']>>;
const tooLarge = () => ({ data: { limited: true, notice: '资料超过单步预算，请缩小范围或分页读取。' }, truncated: true });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

// Compare whole prefixes. Each additional row adds more than any change in the
// omission counter, so the serialized size is monotone.
function fitPrefix<T>(maxBytes: number, low: number, high: number, view: (n: number) => T) {
  let data = view(low);
  if (bytes(data) > maxBytes) return;
  while (low < high) {
    const n = Math.ceil((low + high) / 2);
    const candidate = view(n);
    if (bytes(candidate) <= maxBytes) { low = n; data = candidate; }
    else high = n - 1;
  }
  return { data, kept: low };
}

// For short-range word counts keep rankings and one citable example per room
// before spending space on additional examples. Never cut counts away from terms.
function fitStats(input: Stats, maxBytes: number) {
  const count = Math.max(0, ...input.rooms.map(room => room.hits.length));
  for (const [days, weeks] of [[true, true], [false, true], [false, false]]) {
    const result = fitPrefix(maxBytes, Math.min(1, count), count, keep => ({
      ...input, notice: input.rooms[0]?.notice, daysOmitted: !days, weeksOmitted: !weeks,
      rooms: input.rooms.map(room => ({
        ...room, notice: undefined, days: days ? room.days : undefined, weeks: weeks ? room.weeks : undefined,
        hits: room.hits.slice(0, keep), omittedHits: Math.max(0, room.hits.length - keep)
      }))
    }));
    if (result) return { data: result.data, truncated: true };
  }
  return tooLarge();
}

// A room total, its citation and the ordered term counts are indivisible. Trim the same
// periods across rooms, never individual occurrences or whole comparison subjects.
function fitMetrics(input: Metrics, maxBytes: number) {
  const first = input.rooms[0], count = first?.groups.length || 0;
  const media = !!first && 'media' in first.total;
  const kinds = (['subtitle', 'danmaku'] as const).filter(k => first && k in first.total);
  const columns = ['period', ...(media ? ['media.seconds', 'media.days', 'media.meanSecondsPerCoveredDay'] : [])];
  for (const kind of kinds) {
    columns.push(kind + '.files', kind + '.days', kind + '.cues');
    if (input.terms.length) columns.push(kind + '.occurrences');
  }
  // Only the model projection uses compact rows. Keep nulls for missing observations
  // and include the period in each row, so missing months never shift a comparison.
  const compact = input.rooms.map(({ groups, dailyPeaks, yearTotals, excerpt, ...room }) => ({
    room: { ...room, excerpt: excerpt?.split('，', 1)[0] }, dailyPeaks, yearTotals,
    rows: groups.map(group => {
      const row: Array<string | number | number[] | null> = [group.period];
      if (media) row.push(group.media?.seconds ?? null, group.media?.days ?? null, group.media?.meanSecondsPerCoveredDay ?? null);
      for (const kind of kinds) {
        const value = group[kind];
        row.push(value?.files ?? null, value?.days ?? null, value?.cues ?? null);
        if (input.terms.length) row.push(value?.occurrences ?? null);
      }
      return row;
    })
  }));
  let omitYears = false;
  const view = (keep: number, peaks: boolean) => ({
    ...input, ...(keep > 0 && { groupColumns: columns }), omittedGroupsPerRoom: count - keep, dailyPeaksOmitted: !peaks,
    ...(omitYears && { yearTotalsOmitted: true }),
    rooms: compact.map(({ room, dailyPeaks, yearTotals, rows }) => ({
      ...room, ...(!omitYears && yearTotals && { yearTotals }), ...(peaks && { dailyPeaks }), groups: rows.slice(0, keep)
    }))
  });
  if (compact.some(c => c.yearTotals) && bytes(view(0, false)) > maxBytes) omitYears = true;
  const fit = fitPrefix(maxBytes, 0, count, keep => view(keep, false));
  if (!fit) return tooLarge();
  const withPeaks = view(fit.kept, true);
  return { data: bytes(withPeaks) <= maxBytes ? withPeaks : fit.data, truncated: true };
}

/** Preserve complete rows and coverage metadata, then bound arrays rather than slicing serialized JSON. */
export function boundedReadEvidence(input: unknown, maxBytes = 6000, unsafe: (text: string) => boolean = () => false): { data: unknown; truncated: boolean } {
  const kind = Array.isArray((input as { rooms?: unknown })?.rooms) ? (input as { kind?: string }).kind : undefined;
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return unsafe(value) ? '[不可用资料]' : value.slice(0, 700);
    if (Array.isArray(value)) return value.slice(0, kind === 'recording-metrics' ? 64 : 32).map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]));
    return value;
  };
  const data = clean(input);
  let truncated = JSON.stringify(data) !== JSON.stringify(input);
  if (bytes(data) <= maxBytes) return { data, truncated };
  if (kind === 'recording-metrics') return fitMetrics(data as Metrics, maxBytes);
  if (kind === 'recording-stats') return fitStats(data as Stats, maxBytes);
  const arrays: unknown[][] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { arrays.push(value); value.forEach(visit); }
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(data);
  while (bytes(data) > maxBytes) {
    const longest = arrays.filter(items => items.length > 1).sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0];
    if (!longest) return tooLarge();
    longest.pop(); truncated = true;
  }
  return { data, truncated };
}

export function collectReadCitations(value: unknown, citations: Set<string>): void {
  if (Array.isArray(value)) value.forEach(item => collectReadCitations(item, citations));
  else if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    const fields = row.kind === 'public-search' ? ['text', 'excerpt', 'title'] : ['text', 'excerpt'];
    if (typeof row.evidenceId === 'string' &&
        fields.some(key => typeof row[key] === 'string' && row[key] !== '[不可用资料]' && (row[key] as string).trim())) {
      citations.add(row.evidenceId);
    }
    Object.values(row).forEach(item => collectReadCitations(item, citations));
  }
}
