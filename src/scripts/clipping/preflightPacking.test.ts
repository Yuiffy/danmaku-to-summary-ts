import { packPreflightPrompt } from './preflightPacking';

const marker = '\nSOURCE EVIDENCE:\n';
const prompt = (input: unknown) => 'rules' + marker + JSON.stringify(input);
const audience = [{ id: 'D1', time: 0.25, text: '为什么？' }, { id: 'D2', time: 200, text: '结束' }];
const rawText = '小岁说什么？';
const originalAsrSpans = Array.from({ length: 40 }, (_, i) => ({
    id: 'R' + i, start: i, end: i + 0.99, rawText, recognizedText: i ? rawText : '小碎说什么？',
    timingPrecision: 'segment', words: null, phonemeCorrections: [], ...(i ? {} : { confidence: 0 })
}));
const subtitles = originalAsrSpans.map((span, i) => ({
    id: 'G' + i, start: i, end: i + 0.989, rawRef: span.id, text: '小岁说什么', beforeAliases: span.recognizedText,
    speaker: 'UNKNOWN', ...(i === 1 ? { audienceBefore: [audience[0]], automaticNormalizations: [{ value: '岁' }] } : {})
}));
const input = { subtitles, originalAsrSpans, audience, hits: [{ id: 'K1', cueId: 'G2' }], unpromptedChecks: [] };

function expand(table: any) {
    return table.rows.map((values: any[]) => ({ ...table.common,
        ...Object.fromEntries(table.columns.map((key: string, i: number) => [key, values[i]])),
        ...values[table.columns.length] }));
}

test('preflight packing round trips all evidence, timing, inline chat and ASR differences', () => {
    const packed = packPreflightPrompt(prompt(input));
    expect(packed.length).toBeLessThan(prompt(input).length * 0.8);
    const data = JSON.parse(packed.split(marker)[1]);
    data.originalAsrSpans = expand(data.originalAsrSpans);
    for (const span of data.originalAsrSpans) if (span.recognizedText === true) span.recognizedText = span.rawText;
    data.subtitles = expand(data.subtitles);
    for (const cue of data.subtitles) if (cue.beforeAliases === true) {
        cue.beforeAliases = data.originalAsrSpans.find((span: any) => span.id === cue.rawRef).rawText;
    }
    const inline = data.subtitles.flatMap((cue: any) => cue.audienceBefore || []);
    expect(data.audience).toEqual(['D1', audience[1]]);
    data.audience = data.audience.map((item: any) => typeof item === 'string' ? inline.find((x: any) => x.id === item) : item);
    expect(data).toEqual(input);
    expect(packPreflightPrompt(packed)).toBe(packed);
});

test('short, malformed and ambiguous inputs stay untouched', () => {
    for (const text of ['no packet', marker + '{', prompt({ ...input, subtitles: subtitles.slice(0, 2) }),
        prompt({ ...input, originalAsrSpans: [...originalAsrSpans, originalAsrSpans[0]] }),
        prompt({ ...input, subtitles: [...subtitles, { ...subtitles[1], id: 'G41' }] })]) {
        expect(packPreflightPrompt(text)).toBe(text);
    }
});
