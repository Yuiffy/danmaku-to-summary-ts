/** Recognition labels belong to evidence, never to visible dialogue. */
export const placeholder = /^(?:UNKNOWN|SPEAKER[_ -]?\d+|未知说话人)$/iu;
const prefix = /^\[\s*(UNKNOWN|SPEAKER[_ -]?\d+|未知说话人)(?:\s+[+-]?[\d.\s]+)?\s*\]\s*/iu;
const colors: Record<string, string> = {
    '岁己': 'FFB5D1', '犬绒': 'FFD092', '弥月': '91EDFF',
    '十六萤': 'A8FBC0', '栞栞': 'DBC1FF', '灰泽满': 'B7C9FF'
};
const fallback = ['FFB5D1', '91EDFF', 'FFD092', 'A8FBC0', 'DBC1FF', 'B7C9FF', 'FFAAA3', 'FFF098'];

export function visibleDialogue(value: string) {
    return value.trim().replace(prefix, '').trim();
}

export function speakerFill(label: string, index: number) {
    if (!label || placeholder.test(label)) return 'FFFFFF';
    const known = Object.keys(colors).find(name => label.startsWith(name));
    return known ? colors[known] : fallback[index % fallback.length];
}

/** Transfer a verified speaker only at a unique, matching source interval. */
type Cue = { start: number, end: number, speaker?: string };
export function projectSpeakers(cues: Cue[], source: Cue[], start: number, sourceTime = (time: number) => time) {
    return cues.map(cue => {
        const from = start + sourceTime(cue.start + .01);
        const to = start + sourceTime(cue.end - .01);
        const rows = source.filter(s => s.start < to && s.end > from);
        if (rows.length !== 1 || !rows[0].speaker || placeholder.test(rows[0].speaker)) return {};
        return { speaker: rows[0].speaker };
    });
}
