const segmentSeconds = 2 * 60 * 60;
const candidateSlotsPerSegment = 6;
const detailSlotsPerSegment = 2;
const maxExtraSegments = 4;

export function longRecordingBudget(duration: number, candidateLimit: number, detailLimit: number) {
    if (!Number.isFinite(duration) || duration <= segmentSeconds) return null;
    const segmentCount = Math.ceil(duration / segmentSeconds);
    const extraSegments = Math.min(segmentCount - 1, maxExtraSegments);
    return {
        segmentCount,
        segmentSeconds,
        candidateLimit: candidateLimit + extraSegments * candidateSlotsPerSegment,
        detailLimit: detailLimit + extraSegments * detailSlotsPerSegment
    };
}

type Budget = NonNullable<ReturnType<typeof longRecordingBudget>>;
type TimedCandidate = { start: number; end: number };

/** Reserve some ranking slots across occupied segments, then fill by the original global score order. */
export function selectLongRecordingCandidates<T extends TimedCandidate>(ranked: T[], budget: Budget) {
    const bySegment = new Map<number, T[]>();
    const segmentOf = (candidate: T) => Math.max(0, Math.min(budget.segmentCount - 1,
        Math.floor(((candidate.start + candidate.end) / 2) / budget.segmentSeconds)));
    for (const candidate of ranked) {
        const segment = segmentOf(candidate);
        const group = bySegment.get(segment) ?? [];
        if (group.length === 0) bySegment.set(segment, group);
        group.push(candidate);
    }

    const reserved = new Set<T>();
    const reserveLimit = Math.floor(budget.candidateLimit / 2);
    for (let index = 0; index < candidateSlotsPerSegment && reserved.size < reserveLimit; index++) {
        for (const group of bySegment.values()) {
            if (group[index]) reserved.add(group[index]);
            if (reserved.size >= reserveLimit) break;
        }
    }

    const selected = new Set(reserved);
    for (const candidate of ranked) {
        if (selected.size >= budget.candidateLimit) break;
        selected.add(candidate);
    }
    const candidates = ranked.filter(candidate => selected.has(candidate));
    const segments = [...bySegment].sort(([first], [second]) => first - second).map(([index, group]) => ({
        index,
        available: group.length,
        reserved: group.filter(candidate => reserved.has(candidate)).length,
        selected: group.filter(candidate => selected.has(candidate)).length
    }));
    return { candidates, segments };
}
