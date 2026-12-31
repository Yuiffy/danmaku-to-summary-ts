/** Read-only handoff from the Web clip list to a Codex-edited local cut. */
export const preset = 'rich_assets';
export const label = '富素材精切';

type Window = { start: number; end: number; duration?: number };
type Media = { mediaPath: string; srtPath: string; burnedSubtitles?: boolean; mediaError?: unknown };
type Baseline = Media & { window: Window; copy?: { title?: string } };
export interface WebClip {
    id: number; status: string; title: string; roomId?: string; metadataPath: string;
    pendingRebuild?: boolean; pendingCut?: boolean; mediaPath: string; srtPath?: string; sourceMediaPath?: string;
    uploadState?: { bvid?: string };
}
export interface Metadata {
    mode: string; uploadId?: number; window: Window; output: Media & { parts?: unknown[] };
    source: { mediaPath: string; srtPath: string; xmlPath?: string };
    rebuildRequired?: boolean; selectionRejection?: unknown; sourceExpansion?: unknown;
    style?: string; editorialTimeline?: unknown; editorialStyle?: { selected?: string; status?: string };
    creativeResult?: { status: string };
    enhancement?: { baseline?: Baseline }; editPlan?: { sourceWindow?: Window; removed?: unknown[] };
    candidateBundle?: unknown; manualRevisionSource?: unknown; localEdit?: unknown;
    qaResult?: { status: string }; audioQa?: { status: string };
    renderedSubtitles?: { revision?: number; clipId?: number };
    ownStreamHumanReview?: { digests?: { video?: string; subtitles?: string } };
}

/** The web ID may point to a finished auto edit. Only use an explicitly retained
 * original with the same recording window. Never infer a source clock from its duration. */
export function ordinaryForCodex(id: number, record: WebClip, meta: Metadata) {
    if (!Number.isSafeInteger(id) || id < 1 || record?.id !== id || (meta.uploadId != null && meta.uploadId !== id)
        || (meta.renderedSubtitles?.clipId != null && meta.renderedSubtitles.clipId !== id)) throw new Error('Web 编号与切片记录不一致');
    if (record.pendingCut || record.pendingRebuild || meta.rebuildRequired || meta.selectionRejection ||
        ['queued', 'rendering', 'uploading', 'pending_cut', 'excluded', 'cancelled'].includes(record.status)) {
        throw new Error('该 ID 未完成普通版或有待处理任务，先核对 Web 状态和已有修订');
    }
    if (!['own_stream_fun_review', 'manual_clip_queue', 'topic_candidate_manual_cut', 'local_review'].includes(meta.mode)
        || meta.candidateBundle || meta.output?.parts?.length || meta.localEdit || meta.manualRevisionSource ||
        meta.editorialTimeline || meta.style === 'highlight_first' ||
        (meta.editorialStyle?.selected === 'highlight_first' && meta.editorialStyle?.status === 'completed')) {
        throw new Error('请使用单场普通切片 ID，避免对已合成的特效、前置或多源成片再次剪辑');
    }
    const edited = meta.creativeResult?.status === 'edited';
    const saved = edited ? meta.enhancement?.baseline : undefined;
    if ((!edited && meta.style === 'precision') || (edited && (!saved?.window || !saved.copy || meta.sourceExpansion || meta.renderedSubtitles
        || meta.qaResult?.status !== 'passed' || meta.audioQa?.status !== 'passed'
        || saved.mediaPath === meta.output?.mediaPath || saved.srtPath === meta.output?.srtPath
        || saved.window.start !== meta.editPlan?.sourceWindow?.start || saved.window.end !== meta.editPlan?.sourceWindow?.end))) {
        throw new Error('已有精切缺少与当前来源一致的普通底版，请核对原普通片 ID');
    }
    const output = saved ?? meta.output, window = saved?.window ?? meta.window;
    if (!output?.burnedSubtitles || !output.mediaPath || !output.srtPath || output.mediaError ||
        !meta.source?.mediaPath || !meta.source.srtPath || !window || !Number.isFinite(window.start) || window.start < 0 ||
        !Number.isFinite(window.end) || window.end <= window.start || (!edited && meta.editPlan?.removed?.length)
        || (window.duration != null && (!Number.isFinite(window.duration) || Math.abs(window.duration - (window.end - window.start)) > .05))) {
        throw new Error('需要有对应原录播、字幕和连续时间窗的普通成片');
    }
    return { version: 1, preset, label, clipId: id, status: record.status, roomId: record.roomId,
        title: saved?.copy?.title ?? record.title, existingBvid: record.uploadState?.bvid ?? null,
        sourceWindow: { start: window.start, end: window.end },
        baseline: { mediaPath: output.mediaPath, srtPath: output.srtPath,
            retained: !!saved, subtitleRevision: meta.renderedSubtitles?.revision ?? null },
        uploadAuthorized: false };
}

export const editorialBrief = [
    '先听原音和前后文，核对已确认改词、说话人和指代。按铺垫、升级、回扣决定保留段。',
    '按动作和关键词选景别。每处看开始、中间、结束原帧，补道具、表情和装扮证据，缺图再按场景制作。',
    '真实弹幕逐字引用，气泡和入场音同步。组合贴图按原话分层入场，核对数量、手指落点和遮挡。',
    '另存独立样片，回听剪口和音效，检查手机预览。原 ID、原文件和线上稿件保持不变。'
];

type Layer = { id: string; motion?: string; delay?: number; duration?: number;
    x?: number; y?: number; width?: number; heightLimit?: number; outfit?: string };
type Effect = {
    id: string; start: number; end: number; reason?: string;
    zoom?: { framing?: string; target?: string; scale?: number; x?: number; y?: number }; focusInset?: unknown; faceInset?: unknown;
    sticker?: Layer | { kind: 'composition'; layers: Layer[] };
    danmaku?: { text: string; style: string; side?: string };
    sound?: string | { id: string; offsetSeconds?: number };
};
type Plan = { effects: Effect[]; assetDigests?: Record<string, string> };
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Measure the final plan, including removals made by visual QA. A review aid,
 * never a quality score or a source of publishing authority. */
export function richStoryboard(plan: Plan) {
    if (!Array.isArray(plan?.effects)) throw new Error('需要包含 effects 的成片剪辑计划');
    const materials = new Set<string>();
    const shots = plan.effects.map(row => {
        if (![row.start, row.end].every(Number.isFinite) || row.start < 0 || row.end <= row.start) {
            throw new Error('分镜起止时间无效');
        }
        const s = row.sticker;
        const stack: Layer[] = !s ? [] : 'layers' in s ? s.layers : [s];
        const layers = stack.map(layer => {
            if (/^[0-9a-f]{64}$/i.test(plan.assetDigests?.[layer.id] ?? '')) materials.add(layer.id);
            const at = round(row.start + (layer.delay ?? 0));
            const end = layer.duration == null ? row.end : round(at + layer.duration);
            if (!Number.isFinite(at) || !Number.isFinite(end) || at < row.start - .001 || end > row.end + .001 || end <= at) {
                throw new Error(row.id + ' 图层超出分镜区间');
            }
            return { id: layer.id, motion: layer.motion, at, end, x: layer.x, y: layer.y, width: layer.width,
                heightLimit: layer.heightLimit, outfit: layer.outfit };
        });
        const sound = typeof row.sound === 'string' ? { id: row.sound } : row.sound;
        return { id: row.id, start: row.start, end: row.end, reason: row.reason,
            framing: row.zoom?.framing || row.zoom?.target || (row.faceInset ? 'faceInset' : row.focusInset ? 'focusInset' : 'source'),
            scale: row.zoom?.scale, x: row.zoom?.x, y: row.zoom?.y,
            layers, ...(row.danmaku ? { quote: row.danmaku.text, quoteStyle: row.danmaku.style, side: row.danmaku.side } : {}),
            ...(sound ? { sound: sound.id, soundAt: round(row.start + (sound.offsetSeconds ?? 0)) } : {}) };
    });
    const quotes = shots.filter(s => s.quoteStyle === 'bubble');
    return { version: 1, preset, label, uploadAuthorized: false, shots, materials: [...materials],
        layeredShots: shots.filter(s => s.layers.length > 1).length, sounds: shots.filter(s => s.sound).length,
        bubbles: quotes.length, bubblePops: quotes.filter(s => s.sound === 'bubble_pop' && s.soundAt === s.start).length,
        review: materials.size ? '核对道具和表情是否贴合原话、指向与入场是否到位，按手机尺寸回看。'
            : '本版未使用可核实的图库贴图。回看原帧，按场景补素材或保留普通版。' };
}
