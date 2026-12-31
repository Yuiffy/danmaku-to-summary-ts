import { applyVisualQaRepair } from './creative_qa_repair.js';

type Fields = Record<string, any>;
type Speech = { id: string; start: number; end: number };

/** Limit an optional visual cue, never the footage, subtitles or audio.
 * A correction must leave every cited line in the same visual interval.
 * The normal timing, coverage and evidence validator runs afterwards. */
export function limitVisualDuration(draft: Fields, speech: Speech[], duration: number, limit: number) {
    if (!Array.isArray(draft?.moments) || !Number.isFinite(limit) || limit < .6) return;
    const changes: Array<{ index: number; from: number; to: number }> = [];
    const moments = draft.moments.map((row: Fields, index: number) => {
        if (!row || !Number.isFinite(row.start) || !Number.isFinite(row.end)
            || row.end > duration + .0005 || row.end - row.start <= limit + .0005
            || row.end - row.start > limit + .5 || !Array.isArray(row.speechIds) || !row.speechIds.length) return row;
        const end = Math.round((row.start + limit) * 1000) / 1000;
        if (!row.speechIds.every((id: unknown) => speech.some(cue =>
            cue.id === id && cue.start < end && cue.end > row.start))) return row;
        changes.push({ index: index + 1, from: row.end, to: end });
        return { ...row, end };
    });
    return changes.length ? { draft: { ...draft, moments }, changes } : undefined;
}

/** A failed review can name the optional visuals to remove. It never approves
 * the result. Fall back to a separate repair request for ambiguous advice. */
export function reviewRemovals(qa: Fields, plan: Fields, raw: Fields) {
    if (qa?.approved !== false || qa.needsSourceExpansion || qa.checks?.meaning !== true
        || !Array.isArray(qa.issues) || !qa.issues.length || !Array.isArray(qa.repairs) || !qa.repairs.length
        || !Array.isArray(plan?.effects) || !Array.isArray(raw?.effects)) return;
    for (const row of qa.repairs) {
        if (typeof row?.momentId !== 'string' || typeof row.reason !== 'string' || !row.reason.trim() || row.reason.length > 300
            || !Array.isArray(row.remove) || !row.remove.length) return;
        const rendered = plan.effects.find((effect: Fields) => effect.id === row.momentId);
        if (!rendered || row.remove.some((key: unknown) => typeof key !== 'string' || !Object.hasOwn(rendered, key) || !rendered[key])) return;
    }
    const repair = { repairs: qa.repairs };
    try {
        // Same whitelist as the existing fallback. No edits to geometry,
        // transcript, source ranges, or sound can be supplied by the reviewer.
        const next = applyVisualQaRepair(raw, repair);
        return { repair, raw: next };
    } catch { return; }
}
