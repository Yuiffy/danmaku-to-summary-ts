import { deferredSelectionRows, numberedDeferredRows } from './reviewSelectionHistory';

type Data = Record<string, any>;
type Entry = { start?: number; label: string; title: string; mark?: string };
const pathKey = (value: unknown) => String(value || '').replace(/\\/gu, '/').toLowerCase();
const validId = (value: unknown) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const position = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : Infinity;
const clock = (value: number) => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;

/** The ranking label is a memory aid only. Never edit public copy, selection history or cue evidence. */
function topicLabel(value: unknown): string {
    const text = String(value || '').replace(/\s+/gu, ' ').trim().replace(/^【(?:小岁|岁己|老岁片)】\s*/u, '')
        .replace(/^(?:主播|小岁|岁己)?(?:聊到|谈到|聊起|谈起|说起|提到|关于)/u, '').replace(/[。，、！？!?]+$/u, '');
    if (!text) return '话题待核';
    const chars = Array.from(text);
    if (chars.length <= 12) return text;
    // Historical titles can include a second independent clause. Prefer a complete short phrase.
    const first = text.split(/[，。；！？,!?｜|与]/u)[0];
    if (Array.from(first).length >= 4 && Array.from(first).length <= 10) return first;
    return chars.slice(0, 9).join('').trimEnd() + '…';
}

export function deferredPresentations(metadata: Data, results: Data[]) {
    const rows = numberedDeferredRows(deferredSelectionRows(metadata));
    return rows.map(row => {
        const changedTiming = Boolean(row.sourceSrtPath && metadata.source?.srtPath
            && pathKey(row.sourceSrtPath) !== pathKey(metadata.source.srtPath));
        const sameSource = (result: Data) => !changedTiming
            && pathKey(result.source?.srtPath) === pathKey(row.sourceSrtPath || metadata.source?.srtPath)
            && (!row.sourceMediaPath || !result.source?.mediaPath || pathKey(row.sourceMediaPath) === pathKey(result.source.mediaPath));
        const made = results.find(result => sameSource(result) && result.output?.burnedSubtitles === true
            && !result.rebuildRequired && Number.isFinite(row.start) && Number.isFinite(row.end)
            && result.window?.start <= row.start && result.window?.end >= row.end);
        const id = made && metadata.uploadRegistry?.clipIdsByReviewIndex?.[made.reviewIndex ?? made.window?.index];
        const resolved = metadata.deferredResolutions?.find((resolution: Data) =>
            [row.selectionKey, ...(row.selectionAliases || [])].includes(resolution.selectionKey));
        const deferred = row.phase === 'publication' && results.find(result => sameSource(result)
            && (result.selectionRejection || result.originalSelectionRejection)?.reason === 'editorial_deferred'
            && result.publication?.index === row.index
            && Number.isFinite(row.start) && result.window?.start === row.start && result.window?.end === row.end);
        return { row, changedTiming, resolvedId: validId(id || resolved?.clipId), deferred };
    });
}

function supportSummary(decisions: Data[]): string {
    const covered = decisions.filter(row => row.curation?.status === 'covered');
    const pending = decisions.filter(row => row.curation?.status === 'needs_review');
    const parts: string[] = [];
    if (covered.length) {
        const confirmed = covered.filter(({ curation }) => ['like', 'favorite', 'repost'].every(action =>
            ['confirmed', 'already_done'].includes(curation.support?.actions?.[action]))).length;
        const disabled = covered.filter(row => row.curation.support?.status === 'disabled').length;
        const unknown = covered.length - confirmed - disabled;
        parts.push(`同题跳过 ${covered.length}`);
        if (confirmed) parts.push(`赞藏转已确认 ${confirmed}`);
        if (disabled) parts.push(`未开启互动 ${disabled}`);
        if (unknown) parts.push(`互动未全部确认 ${unknown}`);
    }
    if (pending.length) parts.push(`同题待核 ${pending.length}`);
    return parts.join(' · ');
}

/** WeCom splits oversized lines by byte. Keep each topic with its identifier even for very long streams. */
function paragraphs(entries: Entry[]): string[] {
    const lines: string[] = [];
    let current = '';
    for (const entry of entries.sort((a, b) => position(a.start) - position(b.start))) {
        const time = position(entry.start) === Infinity ? '时间待查' : clock(entry.start!);
        const item = `${time} ${entry.label} ${topicLabel(entry.title)}${entry.mark || ''}`;
        const next = current ? `${current} · ${item}` : item;
        if (Buffer.byteLength(next, 'utf8') > 4096) { lines.push(current); current = item; }
        else current = next;
    }
    return current ? [...lines, current] : lines;
}

export function reviewTimeline(metadata: Data, results: Data[] = [], includeFinals = true): string[] {
    const entries: Entry[] = [];
    const ranked = metadata.aiStatus?.ranking?.selected;
    const selected = new Map<string, string>((Array.isArray(ranked) ? ranked : [])
        .map((row: Data) => [String(row.candidateIndex), row.topic]));
    const ids = metadata.planOnly ? {} : metadata.uploadRegistry?.clipIdsByReviewIndex || {};
    const idOf = (result: Data) => validId(ids[result.reviewIndex ?? result.window?.index]);
    const seen = new Set<Data>();
    const deferred = deferredPresentations(metadata, results);
    for (const { row, changedTiming, resolvedId, deferred: result } of deferred) {
        if (result) seen.add(result);
        const numeric = result && idOf(result);
        const label = numeric && numeric !== resolvedId ? `${row.label}/ID${numeric}` : row.label;
        const topic = row.phase === 'publication' && !changedTiming ? selected.get(String(row.candidateIndex)) : row.topic;
        const mark = changedTiming ? '〔待校时〕' : resolvedId ? `〔已补切ID${resolvedId}〕`
            : row.curation?.status === 'covered' ? '〔同题〕' : row.curation?.status === 'needs_review' ? '〔待查〕' : '';
        entries.push({ start: row.start, label, title: topic || row.title, mark });
    }
    for (const result of includeFinals ? results : []) {
        if (seen.has(result)) continue;
        const id = idOf(result);
        const candidateIndex = result.publication?.candidateIndex ?? result.selectionRejection?.candidateIndex ?? result.candidateIndex;
        entries.push({ start: result.window?.start ?? result.start,
            label: id ? `ID${id}` : metadata.planOnly ? '仅规划' : '未登记',
            title: selected.get(String(candidateIndex)) || result.copy?.title || result.title,
            mark: result.curation?.status === 'covered' ? '〔同题〕' : result.curation?.status === 'needs_review' ? '〔待查〕'
                : result.selectionRejection ? '〔未切〕' : result.style === 'precision' ? '〔精切〕' : '' });
    }
    if (!entries.length) return [];
    const decisions = (metadata.publication?.decisions || []).map((row: Data) => {
        const latest = row.selected && results.find(result => result.publication?.index === row.index && result.curation
            && result.curation.sourceMediaPath === row.curation?.sourceMediaPath && result.curation.sourceSrtSha256 === row.curation?.sourceSrtSha256
            && result.window?.start === row.start && result.window?.end === row.end);
        return latest || row;
    });
    const summary = supportSummary(decisions);
    return [summary, `全场梗概（共${entries.length}条，按录播时间）`, ...paragraphs(entries),
        deferred.length ? '想补切可回复 P 或 R 编号，数字 ID 可在工作台查看。' : '',
        metadata.reviewPath ? `完整记录 ${String(metadata.reviewPath).replace(/\\+/gu, '/')}` : ''].filter(Boolean);
}
