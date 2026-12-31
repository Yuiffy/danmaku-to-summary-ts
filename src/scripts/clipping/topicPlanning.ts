type Group = { start: number; end: number };
type Journal = { requests: unknown[]; failures: unknown[]; preflightGroups?: unknown[] };
type Plan<G, R> = (group: G, journal: Journal, previous?: Promise<void>) => Promise<R>;

/** Read at most one independent group ahead. A caller consumes results in source
 * order, so the existing overlap filter and candidate numbering stay unchanged.
 * An early rejection is captured immediately and reported only on its own turn. */
export function orderedTopicPlanner<G extends Group, R>(
    groups: G[], journal: Journal, parallel: boolean, plan: Plan<G, R>
) {
    if (!parallel || groups.length < 2) return (group: G) => plan(group, journal);
    function start(group: G, previous?: Promise<void>) {
        const local: Journal = { requests: [], failures: [] };
        return Promise.resolve().then(() => plan(group, local, previous)).then(
            value => ({ ok: true as const, value, local }),
            error => ({ ok: false as const, error, local })
        );
    }
    let pending: ReturnType<typeof start> | undefined;
    let index = 0;
    return async (group: G) => {
        if (groups[index] !== group) throw new Error('Unexpected topic planning order');
        const current = pending ?? start(group);
        const next = groups[++index];
        pending = next && group.end <= next.start ? start(next, current.then(() => undefined)) : undefined;
        const result = await current;
        journal.requests.push(...result.local.requests);
        journal.failures.push(...result.local.failures);
        if (result.local.preflightGroups) (journal.preflightGroups ??= []).push(...result.local.preflightGroups);
        if (!result.ok) throw result.error;
        return result.value;
    };
}
