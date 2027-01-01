type Row = Record<string, unknown>;
const marker = '\nSOURCE EVIDENCE:\n';
const rows = (value: unknown): value is Row[] => Array.isArray(value)
    && value.every(item => item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string');

// Only factor out fields shared by every row. Sparse fields stay named in the trailing object.
function table(items: Row[], columns: string[]) {
    const common = Object.fromEntries(Object.entries(items[0] || {}).filter(([key, value]) =>
        !columns.includes(key) && items.every(item => JSON.stringify(item[key]) === JSON.stringify(value))));
    return { columns, common, rows: items.map(item => {
        const values = columns.map(key => item[key]);
        const extra = Object.fromEntries(Object.entries(item).filter(([key]) => !columns.includes(key) && !Object.hasOwn(common, key)));
        if (Object.keys(extra).length) values.push(extra);
        return values;
    }) };
}

/** Change only the model-facing representation, after context selection and before cache lookup. */
export function packPreflightPrompt(prompt: string): string {
    const at = prompt.lastIndexOf(marker);
    if (at < 0) return prompt;
    let input;
    try { input = JSON.parse(prompt.slice(at + marker.length)); } catch { return prompt; }
    const cues = input?.subtitles, spans = input?.originalAsrSpans, audience = input?.audience;
    if (!rows(cues) || !rows(spans) || !rows(audience) || cues.length < 20) return prompt;
    const cueKeys = ['id', 'start', 'end', 'text'];
    const spanKeys = ['id', 'start', 'end', 'rawText'];
    if (cues.every(cue => typeof cue.rawRef === 'string')) cueKeys.push('rawRef');
    if (cues.some(cue => cueKeys.some(key => !Object.hasOwn(cue, key)))
        || spans.some(span => spanKeys.some(key => !Object.hasOwn(span, key)))) return prompt;

    const originals = new Map(spans.map(span => [span.id, span.rawText]));
    if (originals.size !== spans.length) return prompt;
    const inline = new Map<unknown, string>();
    for (const cue of cues) {
        if (rows(cue.audienceBefore)) for (const comment of cue.audienceBefore) {
            if (inline.has(comment.id)) return prompt;
            inline.set(comment.id, JSON.stringify(comment));
        }
        if (typeof cue.beforeAliases === 'string' && cue.beforeAliases === originals.get(cue.rawRef)) cue.beforeAliases = true;
        else if (cue.beforeAliases === true) return prompt;
    }
    for (const span of spans) {
        if (typeof span.rawText === 'string' && span.recognizedText === span.rawText) span.recognizedText = true;
        else if (span.recognizedText === true) return prompt;
    }
    const note = '无损表格：subtitles 和 originalAsrSpans 的 rows 按 columns 顺序读取，末尾可附额外字段对象，common 字段适用于每行。recognizedText 为 true 表示与本行 rawText 完全相同；beforeAliases 为 true 表示与 rawRef 指向的 rawText 完全相同。audience 中的 D 编号引用字幕 audienceBefore 内同编号弹幕原文和时间。保留原始 G/R/D 编号，输出格式不变。';
    const packed = prompt.slice(0, at) + '\n' + note + marker + JSON.stringify({ ...input,
        subtitles: table(cues, cueKeys), originalAsrSpans: table(spans, spanKeys),
        audience: audience.map(comment => inline.get(comment.id) === JSON.stringify(comment) ? comment.id : comment) });
    return packed.length < prompt.length ? packed : prompt;
}
