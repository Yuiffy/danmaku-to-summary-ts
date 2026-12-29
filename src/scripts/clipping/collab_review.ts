/** Verify a rendered multi-room cut on its composed clock. No single-room rebuild is valid here. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

type Data = Record<string, any>;
type Hash = (file: string) => string;
type SourceStat = (input: Data) => Data;
const same = (a: string, b: string) => !!a && !!b && resolve(a) === resolve(b);
const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < .002;
const jsonHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function check(ok: unknown, message: string): asserts ok {
    if (!ok) throw new Error('多视角成片核验失败：' + message);
}

/** Older Web imports stored the exact burned SRT in the transcript tab only. */
export function collabMetadata(m: Data): Data {
    const burned = m.collab?.burnedSubtitles, output = m.output || {}, draft = m.candidateSubtitles;
    check(m.type === 'cross_room_collab' && m.mode === m.type && m.source?.multiSource === true
        && m.qaRequired === true && !m.rebuildRequired && !m.renderedSubtitles && !m.selectionRejection,
    '需要已完成的跨房间版本');
    check(burned?.mode === 'burned' && burned.path && burned.sha256 && burned.sha256 === m.collab.sha256?.srt
        && (output.burnedSubtitles === undefined || output.burnedSubtitles === true)
        && (!draft || (same(draft.path, burned.path) && draft.sha256 === burned.sha256))
        && (!output.srtPath || same(output.srtPath, burned.path)), '字幕与烧录版本不一致');
    check(Number.isFinite(m.duration) && m.duration > 0, '成片时长无效');
    return { ...m, window: { start: 0, end: m.duration, duration: m.duration },
        output: { ...output, burnedSubtitles: true, srtPath: burned.path } };
}

export function collabSnapshot(m: Data, digest: Hash, snapshot: SourceStat, verifyMedia: boolean) {
    const { source, collab, output } = m;
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
    const { sha256, ...evidence } = read(source.dossierPath);
    const plan = read(collab.planPath), resultFile = read(collab.technicalReviewPath);
    const embedded = resultFile.type === 'collab_revision';
    // clips:collab embeds its compiled timeline. An editor export has a separate timeline.
    if (embedded) {
        check(same(collab.timelinePath, collab.technicalReviewPath) && resultFile.version === 1
            && resultFile.output?.burnedSubtitles === true && same(resultFile.output.srtPath, output.srtPath)
            && resultFile.checks?.audioPreservation === 'passed' && resultFile.checks.sourceBindings === 'passed'
            && Math.abs(resultFile.checks.duration - m.duration) <= .15
            && isDeepStrictEqual(plan, resultFile.plan) && jsonHash(plan) === resultFile.planSha256,
        '渲染检查或内嵌镜头方案与导出不符');
    }
    const timeline = embedded ? resultFile.timeline : read(collab.timelinePath);
    const result = embedded ? {
        sourceBinding: resultFile.dossierSha256, dossier: resultFile.dossier || source.dossierPath,
        media: resultFile.output.mediaPath, sha256: resultFile.output.mediaSha256, srtSha256: resultFile.output.srtSha256,
        fullDecode: resultFile.checks.fullDecode, duration: timeline.duration, clips: resultFile.plan.shots.length
    } : resultFile;
    check(evidence.type === 'collab_evidence' && source.dossierSha256 === sha256 && plan.dossierSha256 === sha256
        && result.sourceBinding === sha256 && same(result.dossier, source.dossierPath)
        && jsonHash(evidence) === sha256, '素材清单与剪辑方案不匹配');
    check(same(result.media, output.mediaPath) && result.fullDecode === 'passed' && result.sha256 === collab.sha256.media
        && result.srtSha256 === collab.sha256.srt && Math.abs(result.duration - m.duration) < .05
        && close(timeline.duration, m.duration) && result.clips === plan.shots.length && timeline.shots.length === result.clips,
    '成片与技术检查记录不一致');
    const bound = new Map<string, string>(evidence.files.map((r: Data) => [resolve(r.path), r.sha256]));
    const declared = new Map<string, Data>(source.inputs.map((r: Data) => [r.id, r]));
    check(declared.size >= 2 && declared.size === source.inputs.length && declared.size === evidence.session.sources.length
        && source.primaryId === evidence.session.primaryId && declared.has(source.primaryId), '机位列表不完整');
    const inputs = evidence.session.sources.map((s: Data) => {
        const input = declared.get(s.id);
        check(input && input.roomId === s.roomId && same(input.mediaPath, s.mediaPath) && s.srtPath
            && (embedded || same(timeline.sourcePaths[s.id], s.mediaPath) && same(timeline.reviewedSubs[s.id], s.srtPath)),
        '原录播机位或对应字幕已变更：' + s.id);
        const stats = snapshot({ source: s });
        const mediaSha256 = bound.get(stats.mediaPath);
        check(mediaSha256 && (!verifyMedia || digest(stats.mediaPath) === mediaSha256)
            && bound.get(stats.srtPath) === stats.srtSha256 && (!stats.xmlPath || bound.get(stats.xmlPath) === stats.xmlSha256),
        '原录播或字幕、弹幕已变更 ' + s.id);
        return { id: s.id, roomId: s.roomId, ...stats, mediaSha256 };
    });
    let cursor = 0;
    const shots = plan.shots.map((s: Data, index: number) => {
        const shot = timeline.shots[index], id = s.sourceId;
        if (embedded) check(!shot.mappedOverlays?.length && !shot.overlays?.length, '叠画需单独核验');
        const row = embedded ? { k: shot.sourceId, a: shot.start, b: shot.end, start: shot.outputStart,
            end: shot.outputStart + shot.end - shot.start } : shot;
        check(declared.has(id) && id === row.k && close(row.a, s.start) && close(row.b, s.end)
            && s.start >= 0 && s.end > s.start && s.end <= evidence.media[id].duration + .02
            && close(row.start, cursor) && !(s.overlays || []).length, '镜头或原录播范围已变更');
        cursor += s.end - s.start;
        check(close(row.end, cursor), '剪辑时间线不连续');
        return { sourceId: id, start: s.start, end: s.end };
    });
    check(close(cursor, m.duration) && new Set(shots.map((s: Data) => s.sourceId)).size === declared.size,
        '成片时长或使用机位不匹配');
    const files = [source.dossierPath, collab.planPath, collab.timelinePath, collab.technicalReviewPath]
        .map(file => ({ path: resolve(file), sha256: digest(file) }));
    return { kind: 'cross_room_collab', version: 1, dossierSha256: sha256, primaryId: source.primaryId, inputs, shots, files };
}
