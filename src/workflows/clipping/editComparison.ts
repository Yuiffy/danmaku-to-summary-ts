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
/** Only bridge consecutive kept subtitles, never infer omitted dialogue. */
export function preserveStoryPauses<T extends { fromCue: string; toCue: string; speed?: number;
    holdAfterSeconds?: number; actionBeforeSeconds?: number }>(keep: T[], cues: (Span & { id: string })[]) {
    const indices = new Map(cues.map((cue, i) => [cue.id, i]));
    return keep.map((row, i) => {
        const next = keep[i + 1], end = indices.get(row.toCue);
        if (!next || end === undefined || indices.get(next.fromCue) !== end + 1
            || row.holdAfterSeconds != null || next.actionBeforeSeconds != null
            || (row.speed ?? 1) !== 1 || (next.speed ?? 1) !== 1) return row;
        const gap = cues[end + 1].start - cues[end].end;
        return gap > 0 && gap <= 3 ? { ...row, holdAfterSeconds: gap } : row;
    });
}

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

/** A comparison with the exact kept source intervals can rule out a mix change.
 * This is never a claim that a person or a model has listened. Only newly
 * generated, normal-speed originals may use this path. */
export function originalAudioVerified(plan: Record<string, any>, qa: Record<string, any>): boolean {
    const within = (x: unknown, low: number, high: number) =>
        typeof x === 'number' && Number.isFinite(x) && x >= low && x <= high;
    const empty = (rows: unknown) => Array.isArray(rows) && rows.length === 0;
    const timeline = plan?.timeline;
    if (plan?.workflow !== 'creative' || plan.music || plan.contextQuestion
        || !Array.isArray(plan.effects) || plan.effects.some((row: any) => !row || row.sound)
        || !empty(plan.audioAdjustments ?? []) || !empty(timeline?.speedWindows ?? []) || !empty(timeline?.holds ?? [])
        || qa?.version !== 1 || qa.status !== 'passed' || !empty(qa.issues) || !empty(qa.effects) || !empty(qa.spedSpans)
        || qa.sampleRate !== 16000 || qa.channels !== 2 || !Number.isSafeInteger(qa.dialogueBlocksChecked) || qa.dialogueBlocksChecked < 1
        || ![qa.originalPcmSha256, qa.renderedPcmSha256].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/u.test(x))
        || !within(plan.duration, .1, 86400) || !within(qa.seconds, plan.duration - .1, plan.duration + .1)
        || !within(qa.correlation, .99, 1.000001) || !within(qa.gain, .97, 1.03) || !within(qa.originalGain, .97, 1.03)
        || !within(qa.peak, .001, .99) || !within(qa.outsideErrorRms, 0, .01)) return false;
    if (!timeline) return empty(qa.seams ?? []);
    if (!Array.isArray(timeline.keep) || !timeline.keep.length || !Array.isArray(qa.seams)) return false;
    let end = 0, duration = 0;
    for (const row of timeline.keep) {
        if (!row || !within(row.start, end, 86400) || !within(row.end, row.start + .001, 86400)
            || row.hold || (row.speed ?? 1) !== 1) return false;
        duration += row.end - row.start;
        end = row.end;
    }
    const cuts = joins(timeline.keep);
    return within(duration, plan.duration - .01, plan.duration + .01) && cuts.length === qa.seams.length
        && cuts.every((cut, i) => {
            const seam = qa.seams[i];
            return seam?.suspect === false && within(seam.jump, 0, .1)
                && seam.at === cut.at && seam.left === cut.left && seam.right === cut.right;
        });
}

const compactTarget = (duration: number) => Math.max(6, duration * .08);

/** At 1×, even a perfect alternative must retain the union of all protected
 * speech. Subtract the validator's endpoint tolerance before ruling it out. */
export function compactCanSaveTime(duration: number, protectedSpans: Span[]): boolean {
    let last = 0, minimum = 0;
    for (const span of [...protectedSpans].sort((a, b) => a.start - b.start)) {
        if (!Number.isFinite(span.start) || !Number.isFinite(span.end) || span.end < span.start) return true;
        const end = span.end - .002;
        minimum += Math.max(0, end - Math.max(last, span.start + .002));
        last = Math.max(last, end);
    }
    return duration - minimum + .001 >= compactTarget(duration);
}

export function preferCompact(base: { duration: number; keep: Span[] }, alt: { duration: number; keep: Span[] }) {
    const saved = base.duration - alt.duration;
    return saved >= compactTarget(base.duration) && alt.duration >= base.duration * .35 &&
        joins(alt.keep).length <= Math.max(4, Math.ceil(alt.duration / 8));
}

/** Keep the complete conversation available for attribution, but don't bind
 * public copy to a line a precision cut is explicitly required to remove. */
export function precisionCitationFilter(clip: Span & { topicEditPlan?: {
    sourceSha256: string; sourceStart: number; sourceEnd: number; ranges: (Span & { action: string })[];
} }, sourceSha256: string) {
    const plan = clip.topicEditPlan;
    if (!plan || !sourceSha256 || plan.sourceSha256 !== sourceSha256 || Math.abs(plan.sourceStart - clip.start) > .002
        || plan.sourceEnd > clip.end + .002 || !Array.isArray(plan.ranges) || !plan.ranges.some(row => row.action === 'drop')) return;
    const keep = plan.ranges.filter(row => row.action === 'keep');
    return (start: number, end: number) => keep.some(row => start >= row.start - .001 && end <= row.end + .001);
}

/** Scope the automatic edit to the fresh own-stream producer. Manual versions keep their own instructions. */
export function ownPrecisionOptions(room: unknown, baseline: { mode?: string; publicationKind?: string; roomId?: string | number },
    options: Record<string, unknown>, hasLibrary = false) {
    if (String(room) !== '25788785' || String(baseline.roomId ?? room) !== String(room)
        || baseline.mode !== 'own_stream_fun_review' || baseline.publicationKind
        || options.planPath || options.planOnly || options.creativeResumeDirectory || options.creativeSpeedWindows
        || options.creativeCutAfter || options.creativeKeepTailFrom || options.creativeKeepBeats || options.creativeLaughId
        || options.creativeSoundLevelOverrides || options.creativeRadioDanmaku || options.creativeNoDanmaku || options.note
        || options.creativeEditorialFeedback || options.repairTiming || options.creativeOriginalPace === false) return {};
    const libraryStickers = hasLibrary && !options.creativeNoSticker && !options.creativeContentOnly;
    return { creativeOriginalPace: true, creativeNoMusic: true, creativeNoSticker: !libraryStickers,
        creativeLibraryStickers: libraryStickers, creativeNoStorySpeed: true };
}

export const suiStoryGuidance = '从保留下来的原话识别最早的起因和最后一次有效回应。先找问题的答案，再找最初的问题后来怎样了。'
    + '同一设定换人、换场景或反过来成立时，保留能听懂这种变化的过渡。多次强调有升级或观众接梗时不能当作口水删掉。'
    + '短问答已经完整就连续保留。笑、吸气、改口、读弹幕和等待揭晓的停顿属于表演，保留原声到反应落地。'
    + '保留原速，music=none，laughter=false。不添加音效、笑声或定格。跨时段不能伪装成即时对答。证据不足保留原边界。';

export const suiTitleGuidance = '标题要让没看直播的人一眼读懂笑点。优先把片中具体事物和出乎意料的用途、主客互换或结果写成一句自然的话。'
    + '自造名词能用片中原话解释时，紧跟一句它到底做什么；有鲜明细节就说出谁做了什么。'
    + '不要只写“聊到某事”“没想到”“怎么回事”，不要把玩笑当新闻或把观众的事写成主播经历。标题、封面和简介的事实都必须由保留字幕支持。';

/** Avoid partly visible scrolling text. Never extend an edit just to fit a quote. */
export function suiQuotedComment(draft: { text?: unknown; y?: number; side?: string } | null, nearby: string[], seconds: number) {
    const text = typeof draft?.text === 'string' ? draft.text.trim() : '';
    const y = draft?.y ?? .16;
    if (!text || text.length > 16 || /[\p{Cc}\p{Cf}{}\\]|^\[.*\]$/u.test(text)
        || !nearby.some(line => line.trim() === text)
        || !Number.isFinite(seconds) || seconds < Math.max(1.5, .25 + text.length / 6)
        || !Number.isFinite(y) || y < .06 || y > .45) return undefined;
    return { text, style: 'bubble', y, size: 1,
        ...(draft?.side === 'left' || draft?.side === 'right' ? { side: draft.side } : {}) };
}

interface CallbackCandidate extends Span { index: number; title?: string; globalSelection?: { topic?: string } }
interface CallbackCheck { candidateIndex: number; sourceAt: number; at: number; term: string }
function* phrases(text: string) {
    for (const part of text.toLowerCase().match(/[a-z0-9\u4e00-\u9fff]+/gu) || []) {
        for (let length = 4; length <= 6; length++) {
            for (let i = 0; i <= part.length - length; i++) yield part.slice(i, i + length);
        }
    }
}

/** Review leads only. No new clip, retained span, score, or evidence ID is inferred from a repeated phrase. */
export function suiCallbackChecks(candidates: CallbackCandidate[], source: (Span & { text: string })[]): CallbackCheck[] {
    const topics = candidates.map(row => new Set([...phrases(String(row.title || '').slice(0, 100)),
        ...phrases(String(row.globalSelection?.topic || '').slice(0, 100))]));
    const wanted = new Set(topics.flatMap(terms => [...terms]));
    if (!wanted.size) return [];
    const hits = new Map<string, Span[]>();
    let bins = 0;
    for (const cue of source) {
        if (!(cue.start >= 0 && Number.isFinite(cue.end) && cue.end > cue.start)) continue;
        bins = Math.max(bins, Math.floor(cue.start / 30) + 1);
        const found = new Set<string>();
        for (const term of phrases(String(cue.text || ''))) {
            if (!wanted.has(term) || found.has(term)) continue;
            found.add(term);
            if (!hits.has(term)) hits.set(term, []);
            hits.get(term)!.push(cue);
        }
    }
    const weight = new Map<string, number>();
    for (const [term, rows] of hits) {
        const count = new Set(rows.map(row => Math.floor(row.start / 30))).size;
        if (count <= bins * .05) weight.set(term, term.length * Math.log((bins + 1) / (count + 1)));
    }
    return candidates.flatMap(({ index, start, end }, i) => {
        const matches: (CallbackCheck & { score: number })[] = [];
        for (const term of topics[i]) {
            const score = weight.get(term), rows = hits.get(term);
            if (!score || !rows) continue;
            const first = rows.find(c => c.start >= start && c.end <= end);
            if (!first) continue;
            for (const row of rows) {
                if (row.start >= end + 45 && row.start <= end + 1500) {
                    matches.push({ candidateIndex: index, sourceAt: first.start, at: row.start, term, score });
                }
            }
        }
        const picks: CallbackCheck[] = [];
        for (const match of matches.sort((a, b) => b.score - a.score || a.at - b.at)) {
            if (picks.every(p => Math.abs(p.at - match.at) > 40)) {
                picks.push({ candidateIndex: index, term: match.term, sourceAt: match.sourceAt, at: match.at });
                if (picks.length === 2) break;
            }
        }
        return picks.sort((a, b) => a.at - b.at);
    });
}

type StoryRange = { fromCue: string; toCue: string; role: string; speed?: number; speedReason?: string;
    actionBeforeSeconds?: number; holdAfterSeconds?: number };
export function originalPaceKeep(keep: StoryRange[], cues: (Span & { id: string })[], allowPauses: boolean) {
    const original = keep.map(row => {
        const copy = { ...row };
        delete copy.speed;
        delete copy.speedReason;
        return copy;
    });
    if (!allowPauses) return original;
    const preserved = preserveStoryPauses(original, cues);
    return preserved.map((row, i) => {
        const next = original[i + 1];
        if (!next || keep[i].speed != null || keep[i + 1].speed != null) return original[i];
        const reveal = row.role === 'setup' && ['escalation', 'payoff'].includes(next.role);
        const response = ['escalation', 'payoff'].includes(row.role) && next.role === 'reaction';
        return reveal || response ? row : original[i];
    });
}

/** Time values in the label come from the deletion on the original clock.
 * Placement comes from the 1x output clock, without changing the audio or frames. */
export function sourceGapBadges(timeline: { keep: Span[]; holds?: unknown[]; speedWindows?: unknown[] }) {
    if (timeline.holds?.length || timeline.speedWindows?.length ||
        timeline.keep.some(s => (s.speed ?? 1) !== 1 || s.hold || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start >= s.end)) return [];
    let output = 0;
    return timeline.keep.flatMap((s, i) => {
        const start = output, length = s.end - s.start;
        output += length;
        const gap = i ? s.start - timeline.keep[i - 1].end : 0;
        if (gap < 60 || length < 1.5) return [];
        const seconds = Math.round(gap);
        return [{ start: Number(start.toFixed(3)), end: Number((start + Math.min(2.5, length)).toFixed(3)),
            text: `${Math.floor(seconds / 60)}分${seconds % 60 ? (seconds % 60) + '秒' : ''}后` }];
    });
}
