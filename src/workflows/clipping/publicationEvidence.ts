import type { Subtitle } from './editPlan';

type Row = Record<string, any>;

// Deduplicate only the nested metadata. Speech text, timing, identity and the
// complete original cue items remain visible to the independent reviewer.
export function referenceSourceEvidence(speech: Subtitle[], cues: unknown) {
    const key = (row: Row) => JSON.stringify([row.start, row.end, row.text]);
    const bySpeech = new Map<string, { cueId: string; item: Row } | null>();
    if (Array.isArray(cues)) for (const cue of cues) {
        if (!cue?.id || !Array.isArray(cue.items)) continue;
        for (const item of cue.items) {
            if (!Number.isSafeInteger(item?.index)) continue;
            const k = key(item);
            bySpeech.set(k, bySpeech.has(k) ? null : { cueId: cue.id, item });
        }
    }
    return speech.map(row => {
        if (!row.asrEvidence && !row.speakerEvidence || row.evidenceItemRef !== undefined) return row;
        const match = bySpeech.get(key(row));
        if (!match) return row;
        const { asrEvidence, speakerEvidence, ...words } = row;
        if (JSON.stringify(match.item.asrEvidence) !== JSON.stringify(asrEvidence)
            || JSON.stringify(match.item.speakerEvidence) !== JSON.stringify(speakerEvidence)) return row;
        return { ...words, evidenceItemRef: { cueId: match.cueId, itemIndex: match.item.index } };
    });
}

export function referenceCreativeHistory(creative?: Row | null, qa?: Row | null) {
    if (!Array.isArray(creative?.history) || !creative.history.length || !Array.isArray(qa?.history)
        || creative.historyRef !== undefined || JSON.stringify(creative.history) !== JSON.stringify(qa.history)) return creative;
    const { history, ...rest } = creative;
    return { ...rest, historyRef: 'qaResult.history' };
}
