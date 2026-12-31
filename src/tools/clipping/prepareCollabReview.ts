/** Adapt an editor's checked export or clips:collab RESULT. Never issue approval. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { collabMetadata, collabSnapshot } from '../../scripts/clipping/collab_review';

const { sourceSnapshot, fileDigest } = require('../../scripts/clipping/source_snapshot');
type Row = Record<string, any>;
export type EditOptions = {
    title?: string; description?: string; coverText?: string; cover?: string; tags?: string;
    prefix?: string; source?: string; dossier?: string; plan?: string; timeline?: string;
};
export const readReviewFile = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));

// Cache large recordings only for the duration of this preflight. The reviewer rechecks them.
export function exportDigests() {
    const hashes = new Map<string, string>();
    return (file: string) => {
        const stat = statSync(file, { bigint: true });
        const key = JSON.stringify([file, String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]);
        if (!hashes.has(key)) hashes.set(key, fileDigest(file));
        return hashes.get(key)!;
    };
}

export function prepareCollabReview(resultPath: string, index: number, opts: EditOptions, digest = exportDigests()) {
    const dir = dirname(resolve(resultPath)), result = readReviewFile(resultPath);
    const inline = result.type === 'collab_revision', paths = result.output || {};
    const issues: string[] = [];
    function asset(label: string, value: string | undefined, fallback?: string) {
        const file = value ? resolve(value) : fallback ? join(dir, fallback) : '';
        if (!file || !existsSync(file) || !statSync(file).isFile() || !statSync(file).size) {
            issues.push(label + '缺失或为空' + (file ? ' ' + file : '')); return '';
        }
        return file;
    }
    function required(label: string, value: unknown) {
        const text = typeof value === 'string' ? value.trim() : '';
        if (!text) issues.push('缺少' + label);
        return text;
    }
    if (result.status !== 'pending_review' || result.uploadReady !== false || (result.type && !inline)) {
        throw new Error('只允许登记待审核的多视角导出');
    }
    const technicalReviewPath = resolve(resultPath);
    const dossierPath = asset('素材清单', opts.dossier || result.dossier, 'DOSSIER.json');
    const planPath = asset('镜头方案', opts.plan || result.planPath, 'PLAN.json');
    const timelinePath = inline ? technicalReviewPath : asset('剪辑时间线', opts.timeline, '剪辑时间线.json');
    const mediaPath = asset('视频', inline ? paths.mediaPath : result.media);
    const srtPath = asset('烧录字幕', inline ? paths.srtPath : mediaPath && mediaPath.slice(0, -extname(mediaPath).length) + '.srt');
    const coverPath = asset('封面', opts.cover || result.coverPath,
        ['封面.jpg', 'cover.jpg', 'cover.png'].find(name => existsSync(join(dir, name))) || '封面.jpg');
    if (mediaPath && !/\.(mp4|webm)$/iu.test(mediaPath)) issues.push('Web 不支持该视频格式');
    if (coverPath && !/\.(jpe?g|png|webp)$/iu.test(coverPath)) issues.push('Web 不支持该封面格式');
    if (srtPath && (!/\.srt$/iu.test(srtPath) || statSync(srtPath).size > 2 * 1024 * 1024 ||
        !readFileSync(srtPath, 'utf8').includes(' --> '))) issues.push('烧录字幕不是有效的 Web 成片 SRT');
    const timeline = inline ? result.timeline : timelinePath && readReviewFile(timelinePath);
    const dossier = dossierPath && readReviewFile(dossierPath), session = dossier?.session;
    const inputs = (session?.sources || []).map(({ id, name, roomId, mediaPath }: Row) => ({ id, name, roomId, mediaPath }));
    const host = inputs.find((s: Row) => s.id === session.primaryId);
    const streamerName = required('主视角名称', host?.name), roomId = required('主视角房间号', String(host?.roomId || ''));
    const full = required('标题', opts.title ?? result.title ?? timeline?.title);
    const prefix = opts.prefix?.trim() ?? full.match(/^【[^】]+】/u)?.[0] ?? '';
    const title = full.startsWith(prefix) ? full.slice(prefix.length).trim() : full;
    if (full && (!title || [...(prefix + title)].length > 80)) issues.push('标题含前缀限 80 字，正文不能为空');
    const description = required('简介', opts.description ?? result.description ?? timeline?.description);
    const coverText = required('封面文字', opts.coverText ?? result.coverText ?? timeline?.caption?.replace(/ {2,}/gu, ' · '));
    const rawTags = opts.tags?.split(/[,，]/u) || result.tags || [streamerName, '联动', '直播切片'];
    const tags = Array.isArray(rawTags) ? [...new Set(rawTags.map(tag => typeof tag === 'string' ? tag.trim() : ''))] : [];
    if (!tags.length || tags.length > 10 || tags.some(tag => !tag || tag.length > 100)) issues.push('请给出 1 至 10 个有效标签');
    const media = inline ? paths.mediaSha256 : result.sha256, srt = inline ? paths.srtSha256 : result.srtSha256;
    if ((inline ? result.checks?.fullDecode : result.fullDecode) !== 'passed') issues.push('视频未通过完整解码');
    if (mediaPath && digest(mediaPath) !== media) issues.push('视频与导出记录不符');
    if (srtPath && digest(srtPath) !== srt) issues.push('字幕与导出记录不符');
    if (issues.length) throw new Error(issues.join('；'));
    const metadataPath = join(dir, 'COLLAB_REVIEW.json');
    const metadata = collabMetadata({
        version: 1, type: 'cross_room_collab', mode: 'cross_room_collab', selectionSource: 'manual_collab',
        status: 'pending_review', uploadReady: false, qaRequired: true, publicCopyPending: true, reviewIndex: index,
        publicationReview: { status: 'pending_review', issues: ['请核对多视角成片、说话人和投稿文案'] },
        roomId, streamerName, duration: timeline.duration, copy: { title, description, coverText, tags },
        upload: { source: opts.source?.trim() || streamerName + '直播联动', prefix, roomId, streamerName, tags },
        source: { multiSource: true, primaryId: host.id, inputs, dossierPath, dossierSha256: dossier.sha256 },
        output: { mediaPath, coverPath, metadataPath, ...(paths.assPath ? { assPath: paths.assPath } : {}) },
        collab: { planPath, timelinePath, technicalReviewPath, chapters: result.chapters || timeline.chapters,
            burnedSubtitles: { mode: 'burned', path: srtPath, sha256: srt }, sha256: { media, srt, cover: digest(coverPath) } }
    });
    collabSnapshot(metadata, digest, sourceSnapshot, true);
    return metadata;
}
