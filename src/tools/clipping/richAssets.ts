/** The Codex handoff is deliberately read-only. No selection, model, encoder,
 * registration or publication code is invoked by this command. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { artifactDigests } from '../../workflows/clipping/enhancement';
import { editorialBrief, label, ordinaryForCodex, preset, richStoryboard, WebClip } from '../../workflows/clipping/richAssets';

const { assertRenderedRevision, fileDigest, sourceSnapshot } = require('../../scripts/clipping/source_snapshot');
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const same = (a: string, b: string) => !!a && !!b && path.resolve(a) === path.resolve(b);
type Caption = { start: number; end: number; text: string; speaker?: string };
type Chat = { time: number; text: string };
type Adapters = {
    record(id: number): WebClip | undefined;
    captions(file: string): Caption[];
    chat(file: string): Promise<Chat[]>;
};

function localFiles(): Adapters {
    const registry = path.resolve(__dirname, '../../../data/runtime/clip_upload_registry.json');
    const topic = require('../../scripts/topic_clipper');
    return { record: id => read(registry).clips?.[id], captions: file => topic.parseTopicSrt(file).segments,
        chat: file => topic.parseDanmakuXml(file) };
}

export async function prepareRichAssets(id: number, io: Adapters) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('需要一个 Web 列表普通切片 ID');
    const row = io.record(id);
    if (!row?.metadataPath) throw new Error('该 Web ID 没有可读取的切片记录');
    const digest = fileDigest(row.metadataPath);
    const m = read(row.metadataPath);
    const handoff = ordinaryForCodex(id, row, m);
    const { baseline, sourceWindow: window } = handoff;
    if (!same(row.mediaPath, m.output.mediaPath) || (row.srtPath && !same(row.srtPath, m.output.srtPath))
        || (row.sourceMediaPath && !same(row.sourceMediaPath, m.source.mediaPath))) {
        throw new Error('Web 列表的当前媒体、字幕或原录播与切片记录不一致');
    }
    assertRenderedRevision(m);
    const source = sourceSnapshot(m);
    const bound = m.ownStreamHumanReview?.source ?? m.renderedSubtitles?.sourceSnapshot;
    if (bound && !isDeepStrictEqual(bound, source)) throw new Error('原录播或字幕已变动，需核对当前修订');
    if (baseline.retained) {
        const { creativeSourceIdentity } = require('../../scripts/clipping/creative_source_expansion');
        if (await creativeSourceIdentity(m.source, m.source) !== m.creativePlan?.sourceId) {
            throw new Error('精切来源与当前原录播不一致，无法定位保留的普通底版');
        }
        const reviewed = await artifactDigests(m);
        // A later authorized cover/copy edit leaves the original video clock unchanged.
        const approval = m.ownStreamHumanReview;
        const current = approval?.status === 'approved' && approval?.clipId === id ? approval.digests : m.qaResult.digests;
        if (reviewed.video !== m.qaResult.digests?.video || reviewed.subtitles !== m.qaResult.digests?.subtitles
            || Object.entries(reviewed).some(([k, v]) => v !== current?.[k])) {
            throw new Error('已审精切成片有变动，无法确认保留的普通底版');
        }
    }
    if (!fs.statSync(baseline.mediaPath).size) throw new Error('普通底版为空');
    const video = fileDigest(baseline.mediaPath), subtitles = fileDigest(baseline.srtPath);
    const prior = m.ownStreamHumanReview?.digests ?? m.qaResult?.digests;
    if (!baseline.retained && ((prior?.video && prior.video !== video) || (prior?.subtitles && prior.subtitles !== subtitles))) {
        throw new Error('普通底版或已审字幕有变动，需核对当前修订');
    }
    const speech = io.captions(baseline.srtPath).map(({ start, end, text, speaker }, i) => ({ id: 'S' + (i + 1), start, end, text, speaker }));
    const context = io.captions(source.srtPath).flatMap(({ start, end, text, speaker }, i) =>
        end > window.start - 30 && start < window.end + 60 ? [{ id: 'R' + (i + 1), start, end, text, speaker }] : []);
    if (speech.some(cue => cue.start < 0 || cue.end <= cue.start || cue.end > window.end - window.start + .25)) {
        throw new Error('普通版字幕时间与原录播窗口不符，请核对版本和时间轴');
    }
    if (!speech.length || !context.some(row => row.end > window.start && row.start < window.end)) {
        throw new Error('普通版或录播窗口缺少可核对的字幕');
    }
    const audience = (source.xmlPath ? await io.chat(source.xmlPath) : []).flatMap(({ time, text }, i) =>
        time >= window.start && time < window.end && text ? [{ id: 'D' + (i + 1), time, text }] : []);
    if (fileDigest(row.metadataPath) !== digest || !isDeepStrictEqual(io.record(id), row)
        || !isDeepStrictEqual(sourceSnapshot(m), source) || fileDigest(baseline.srtPath) !== subtitles) {
        throw new Error('读取过程中切片或来源已变化，请重新核对编号');
    }
    return { ...handoff, metadataPath: row.metadataPath, digests: { metadata: digest, video, subtitles },
        source, clocks: { speech: '普通版片内秒', sourceWindow: '原录播秒', context: '原录播秒，含前 30 秒和后 60 秒',
            audience: '原录播秒，限窗口内真实弹幕' },
        speech, context, audience, editorialBrief };
}

export async function richCommand(args: string[], io?: Adapters) {
    const { values } = parseArgs({ args, options: { mode: { type: 'string' }, id: { type: 'string' },
        inspect: { type: 'string' }, output: { type: 'string' } } });
    if (![preset, label].includes(values.mode || '') || (!!values.id === !!values.inspect)
        || (values.id && !/^[1-9]\d*$/u.test(values.id)) || ['--mode', '--id', '--inspect', '--output']
            .some(flag => args.filter(x => x === flag || x.startsWith(flag + '=')).length > 1)) {
        throw new Error('富素材精切每次指定一个 --id，或用 --inspect 查看剪辑计划');
    }
    const report = values.inspect ? (() => {
        const row = read(values.inspect);
        return richStoryboard(row.creativePlan ?? row.plan ?? row);
    })() : await prepareRichAssets(Number(values.id), io || localFiles());
    if (!values.output) return report;
    const dest = path.resolve(values.output);
    if (!/\.json$/iu.test(dest)) throw new Error('输出请指定新的 JSON 文件');
    fs.writeFileSync(dest, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    return { label, uploadAuthorized: false, output: dest, ...('clipId' in report
        ? { clipId: report.clipId, title: report.title, existingBvid: report.existingBvid, sourceWindow: report.sourceWindow,
            speech: report.speech.length, context: report.context.length, audience: report.audience.length }
        : { shots: report.shots.length, materials: report.materials.length, layeredShots: report.layeredShots,
            sounds: report.sounds, bubblePops: report.bubblePops, bubbles: report.bubbles, review: report.review }) };
}
