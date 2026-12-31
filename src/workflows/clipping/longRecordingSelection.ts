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

function segmentOf(candidate: TimedCandidate, budget?: Budget | null) {
    return budget ? Math.max(0, Math.min(budget.segmentCount - 1,
        Math.floor(((candidate.start + candidate.end) / 2) / budget.segmentSeconds))) : 0;
}

type RecallCandidate = TimedCandidate & {
    recallSources: string[]; recallScore: number; modelScore: number; sourceCandidateIndices: string[];
    viewingAngles?: { hook: string; evidenceCueIds: string[]; start: number; end: number }[];
    clipIntent?: unknown; base?: { clipIntent?: unknown }; scoreComponents?: { intent?: number };
};

/** Give a grounded model-only observation a chance against comparable local
 * signals. This changes only admission to ranking, never editorial scores. */
export function preferQuietAngles<T extends RecallCandidate>(ranked: T[], selected: T[], budget?: Budget | null) {
    const kept = new Set(selected);
    const swaps: { admitted: string[]; displaced: string[] }[] = [];
    const maxSwaps = Math.floor(selected.length / 10);
    const localOnly = selected.filter(row => row.recallSources.length === 1 && row.recallSources[0] === 'local_signals'
        && !row.clipIntent && !row.base?.clipIntent && !row.scoreComponents?.intent).reverse();
    for (const row of ranked) {
        if (swaps.length >= maxSwaps || !localOnly.length) break;
        if (kept.has(row) || row.modelScore < 80 || row.recallSources.length !== 1 || row.recallSources[0] !== 'model_chunked') continue;
        const anchored = row.viewingAngles?.some(angle => angle.start >= row.start && angle.end <= row.end && angle.end > angle.start
            && angle.hook?.trim().length >= 4 && new Set(angle.evidenceCueIds?.filter(id => /^G\d+$/u.test(id))).size >= 2);
        if (!anchored) continue;
        // Match the existing eight-point recall bonus for corroboration by two sources.
        const index = localOnly.findIndex(other => segmentOf(row, budget) === segmentOf(other, budget)
            && other.recallScore <= row.recallScore + 8);
        if (index === -1) continue;
        const [other] = localOnly.splice(index, 1);
        kept.delete(other); kept.add(row);
        swaps.push({ admitted: row.sourceCandidateIndices, displaced: other.sourceCandidateIndices });
    }
    return { candidates: ranked.filter(row => kept.has(row)), swaps };
}

/** Reserve some ranking slots across occupied segments, then fill by the original global score order. */
export function selectLongRecordingCandidates<T extends TimedCandidate>(ranked: T[], budget: Budget) {
    const bySegment = new Map<number, T[]>();
    for (const candidate of ranked) {
        const segment = segmentOf(candidate, budget);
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
