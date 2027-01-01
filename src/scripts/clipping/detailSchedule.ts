type Pick = { start: number; end: number; globalSelection?: { score?: number } };

/** A split near a chunk limit can leave a short tail. Start longer prompts
 * first, but merge in source order so ties and global candidate IDs stay stable. */
export async function runRecallChunks<T extends { sourceText: string }, R>(
    chunks: T[], concurrency: number, worker: (chunk: T) => Promise<R>, longestFirst = false
): Promise<R[]> {
    const slots = Math.min(chunks.length, Math.max(1, Math.floor(Number(concurrency) || 1)));
    const order = chunks.map((_, i) => i);
    if (longestFirst && slots > 1 && slots < chunks.length) {
        order.sort((a, b) => chunks[b].sourceText.length - chunks[a].sourceText.length);
    }
    const results = new Array<R>(chunks.length);
    let next = 0;
    await Promise.all(Array.from({ length: slots }, async () => {
        while (next < order.length) {
            const i = order[next++];
            results[i] = await worker(chunks[i]);
        }
    }));
    return results;
}

/** Minimize the longest contiguous packet without increasing the number of
 * requests. Cost includes fixed per-candidate output and unique subtitle text.
 * Keeping chronological packets preserves nearby context and stable IDs. */
export function balancedDetails<T extends Pick>(picked: T[], batchSize: number,
    segments: Array<{ start: number; end: number; text: string }>, padding: number): T[][] {
    if (!picked.length) return [];
    const count = Math.ceil(picked.length / batchSize);
    const slack = count * batchSize - picked.length;
    if (!slack) return Array.from({ length: count }, (_, i) => picked.slice(i * batchSize, (i + 1) * batchSize));
    const costs = new Map<string, number>();
    const cost = (start: number, end: number) => {
        const key = start + '-' + end;
        if (!costs.has(key)) {
            const group = picked.slice(start, end);
            const chars = segments.reduce((total, cue) => total + (group.some(c =>
                cue.start <= c.end + padding && cue.end >= c.start - padding) ? (cue.text?.length || 0) + 18 : 0), 0);
            costs.set(key, chars + group.length * 1800);
        }
        return costs.get(key)!;
    };
    let choices = new Map([[0, { max: 0, sum: 0, cuts: [] as number[] }]]);
    for (let i = 1; i <= count; i++) {
        const next = new Map<number, { max: number; sum: number; cuts: number[] }>();
        for (const [start, previous] of choices) {
            for (let end = Math.max(start + 1, i * batchSize - slack); end <= Math.min(start + batchSize, picked.length); end++) {
                const weight = cost(start, end);
                const max = Math.max(previous.max, weight), sum = previous.sum + weight ** 2;
                const old = next.get(end);
                if (!old || max < old.max || max === old.max && sum < old.sum) next.set(end, { max, sum, cuts: [...previous.cuts, end] });
            }
        }
        choices = next;
    }
    const cuts = choices.get(picked.length)!.cuts;
    return cuts.map((end, index) => picked.slice(index ? cuts[index - 1] : 0, end));
}

type Data = Record<string, any>;

/** An extension accepted on an earlier attempt must survive a second repair. */
export function minimumEnds(previous: Record<string, number> | undefined, rejected: Data[], proposed: Data[],
    cues: ReadonlyMap<string, { end: number }>) {
    const bounds = { ...previous };
    function extend(row: Data, end?: number) {
        const id = String(row.candidateIndex);
        if (end && Number.isFinite(end)) bounds[id] = Math.max(bounds[id] || 0, end);
    }
    for (const row of rejected) extend(row, row.minimumEnd);
    for (const row of proposed) {
        if (row.topicEditPlan?.continuation === 'needs_more') extend(row, cues.get(row.endCueId)?.end);
    }
    return bounds;
}

/** Rejections are also full diagnostic artifacts. The editor already receives the original
 * draft, all cue text and audience evidence. Do not recursively resend recall candidates. */
export function repairPrompt(repair: Data) {
    if (repair?.phase || !Array.isArray(repair?.issues) || !Array.isArray(repair.previousPlans)) return repair;
    const issues = repair.issues.map((row: Data) => {
        if (!row || row.reason !== 'topic_boundary_incomplete' || !Array.isArray(row.issues) || !row.issues.length) return row;
        const matches = repair.previousPlans.filter((plan: Data) => String(plan?.candidateIndex) === String(row.candidateIndex));
        if (matches.length !== 1 || !matches[0]?.topicEditPlan) return row;
        const issue = { ...row };
        for (const key of ['base', 'viewingAngles', 'quoteEchoes', 'topicEditPlan']) delete issue[key];
        if (row.grounding) {
            issue.grounding = { ...row.grounding };
            delete issue.grounding.subtitles;
            delete issue.grounding.audience;
        }
        return issue;
    });
    return { ...repair, issues };
}

/** A reviewer may point to a small, exact edge correction. Never infer IDs
 * from prose. These are drafts only: normal grounding, range normalization,
 * independent boundary re-review and all subsequent checks still apply. */
export function edgeDrafts(rejections: Data[], proposals: Data[], cues: Array<{ id: string; start: number; end: number }>,
    allowed: Set<string>): Data[] | undefined {
    if (!rejections.length || new Set(rejections.map(x => String(x.candidateIndex))).size !== rejections.length) return;
    const drafts: Data[] = [];
    for (const row of rejections) {
        const edges = row.suggestedEdges;
        if (row.reason !== 'topic_boundary_incomplete' || !edges || typeof edges.closingReason !== 'string'
            || !edges.closingReason.trim() || edges.closingReason.length > 300) return;
        const matches = proposals.filter(item => String(item.candidateIndex) === String(row.candidateIndex));
        if (matches.length !== 1) return;
        const original = matches[0];
        const plan = original.topicEditPlan;
        if (!Array.isArray(plan?.ranges) || !plan.ranges.length || plan.ranges[0]?.action !== 'keep' || plan.ranges.at(-1)?.action !== 'keep'
            || !Array.isArray(original.evidenceCueIds) || !original.evidenceCueIds.length) return;
        const position = (id: string) => cues.findIndex(cue => cue.id === id && allowed.has(id));
        const a = position(original.startCueId), b = position(original.endCueId);
        const start = position(edges.startCueId), end = position(edges.endCueId);
        if (Math.min(a, b, start, end) < 0 || start > end || start > b || end < a || start === a && end === b
            || Math.abs(start - a) > 4 || Math.abs(end - b) > 4 || cues[end].end < (row.minimumEnd ?? 0)
            || cues.slice(start, end + 2).some(cue => !allowed.has(cue.id))) return;
        const retained = new Set(cues.slice(start, end + 1).map(cue => cue.id));
        if (original.evidenceCueIds.some((id: string) => !retained.has(id))
            || start > position(plan.ranges[0].endCueId) || end < position(plan.ranges.at(-1).startCueId)) return;
        const ranges = plan.ranges.map((range: Data) => ({ ...range }));
        ranges[0].startCueId = edges.startCueId;
        ranges[ranges.length - 1].endCueId = edges.endCueId;
        const next = cues[end + 1];
        drafts.push({ ...original, startCueId: edges.startCueId, endCueId: edges.endCueId,
            topicEditPlan: { ...plan, ranges, nextCueId: next?.id ?? '', continuation: next ? 'next_topic' : 'source_end',
                closingReason: edges.closingReason } });
    }
    return drafts;
}
