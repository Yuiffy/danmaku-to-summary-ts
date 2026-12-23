/** Keep selection upstream of all binding, attribution and media checks. */
export const titlePrompt = '在每条文案中附titleOptions，按直述、悬念、片内原话或忠实转述顺序给3个不同的短标题字符串。三个必须共用本片保留段的evidenceCueIds与同一封面钩子。先按原有规则独立写出最自然、具体的标题填title，再给三种备选。优先有辨识度的原话、人物和具体动作，不能为了悬念虚构旁人、前因或现场，笑点本身精彩时可直给。';
export function titleOptions(row: { title?: string; titleOptions?: unknown }): string[] {
    const options = row.titleOptions;
    if (!Array.isArray(options) || options.length !== 3 || options.some(t => typeof t !== 'string' ||
        !t.trim() || Array.from(t).length > 52 || /[\p{Cc}\p{Cf}]/u.test(t))) return [];
    const clean = options.map(t => t.trim());
    return new Set(clean).size === 3 ? clean : [];
}

export const titleReview = '先读保留字幕确定唯一看点，再逐一比较。默认选0。保留原题的具体事件、人物关系和反差；禁止用脱离背景的单句台词、泛指代、疑问句替代信息充分的原题。仅当原题冗长剧透、错误或漏掉更有趣的关键细节，备选修复该问题且独立可懂、事实更准确、动作或数字更具体、封面和简介无需改动，才允许改选。问句也不得暗示不存在的人物或事件。';
export function alternateTitle(options: string[], pick: unknown, retained: string[]): string | undefined {
    const selected = typeof pick === 'number' && Number.isInteger(pick) && pick >= 1 && pick <= 3 && options?.length === 3
        ? options[pick - 1] : undefined;
    if (!selected) return undefined;
    // Never promote a new paraphrase on a single model vote. Other options remain available for review.
    const plain = (s: string) => s.normalize('NFKC').replace(/[\p{P}\s]/gu, '').toLowerCase();
    const phrase = plain(selected);
    return phrase.length >= 6 && retained.some(text => plain(text).includes(phrase)) ? selected : undefined;
}

/** Divide a short inter-utterance pause without taking the next or preceding word. */
export function pausePadding(gap: number, requested: number) {
    return Math.max(0, Math.min(requested, gap / 2));
}

interface Span { start: number; end: number; speed?: number; hold?: number }
export function joins(spans: Span[]) {
    let time = 0;
    return spans.flatMap((span, i) => {
        time += (span.end - span.start) / (span.speed || 1) + (span.hold || 0);
        const next = spans[i + 1];
        return next && next.start - span.end > .05
            ? [{ at: +time.toFixed(3), left: span.end, right: next.start }] : [];
    });
}

/** Stereo f32le. A sharp discontinuity is a listening cue, never proof of clipped speech. */
export function seamAudio(pcm: Buffer, cuts: ReturnType<typeof joins>) {
    const sample = (frame: number) => (pcm.readFloatLE(frame * 8) + pcm.readFloatLE(frame * 8 + 4)) / 2;
    return cuts.map(cut => {
        const center = Math.round(cut.at * 16000);
        const start = Math.max(1, center - 480), end = Math.min(Math.floor(pcm.length / 8), center + 480);
        let jump = 0, sum = 0;
        for (let i = start; i < end; i++) {
            const delta = Math.abs(sample(i) - sample(i - 1));
            jump = Math.max(jump, delta); sum += delta * delta;
        }
        const rms = Math.sqrt(sum / Math.max(1, end - start));
        return { ...cut, jump: +jump.toFixed(4), suspect: end <= start || (jump > .12 && jump > rms * 10) };
    });
}

export function preferCompact(base: { duration: number; keep: Span[] }, alt: { duration: number; keep: Span[] }) {
    const saved = base.duration - alt.duration;
    return saved >= Math.max(6, base.duration * .08) && alt.duration >= base.duration * .35 &&
        joins(alt.keep).length <= Math.max(4, Math.ceil(alt.duration / 8));
}
