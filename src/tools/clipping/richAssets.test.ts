import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { prepareRichAssets, richCommand } from './richAssets';
import { assertCandidateProjection, ordinaryForCodex, richStoryboard } from '../../workflows/clipping/richAssets';
import { clipStyle } from '../../workflows/clipping/editorialStyle';
import { subtitleRows } from '../../core/admin/subtitles';

function files() {
    const file = (name: string, text: string) => {
        const p = path.join(dir, name);
        fs.writeFileSync(p, text);
        return p;
    };
    const source = { mediaPath: file('source.mp4', 'original'), srtPath: file('source.srt', 'source'),
        xmlPath: file('source.xml', 'xml') };
    const output = { mediaPath: file('clip.mp4', 'burn'), srtPath: file('ordinary.srt', 'reviewed'), burnedSubtitles: true };
    const window = { start: 84, end: 96, duration: 12 };
    const m = { mode: 'own_stream_fun_review', uploadId: 7, source, window, output };
    const record = { id: 7, title: '示例', metadataPath: file('clip.json', JSON.stringify(m)),
        sourceMediaPath: source.mediaPath, ...output, status: 'uploaded', uploadState: { bvid: 'already-posted' } };
    const io = {
        record: (id: number) => id === 7 ? record : undefined,
        captions: (p: string) => p === output.srtPath ? [{ start: .1, end: 2, text: '已审定的字词' }] :
            [10, 59, 85, 120, 170].map(start => ({ start, end: start + 2, text: '原字幕', speaker: '主讲人' })),
        chat: async () => [83, 84, 91, 96].map(time => ({ time, text: '真的？', user: 'not part of evidence' }))
    };
    return { m, record, io, file };
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rich-edit-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function sourceCandidate() {
    const { io, file, m, record } = files();
    const source = { ...m.source, srtPath: file('source.srt', '1\n00:01:20,000 --> 00:01:23,000\n前文\n\n' +
        '2\n00:01:25,000 --> 00:01:28,000\n举个例子\n\n3\n00:01:31,000 --> 00:01:38,000\n结尾\n') };
    const srtPath = file('candidate.srt', '1\n00:00:00,875 --> 00:00:03,875\n举个\n例子\n\n2\n00:00:06,875 --> 00:00:11,875\n结尾\n');
    const captions = (p: string) => subtitleRows(fs.readFileSync(p, 'utf8')).map(row => ({ start: row.at, end: row.end, text: row.text }));
    const { buildSubtitleEvidence } = require('../../scripts/clipping/subtitle_evidence');
    const sourceSha256 = buildSubtitleEvidence(captions(source.srtPath)).sourceSha256;
    const window = { index: 12345678, start: 84.125, end: 96, duration: 11.875 };
    const candidate = { ...record, status: 'needs_review', uploadState: undefined, mediaPath: '', srtPath,
        reviewIndex: window.index, candidateIndex: String(window.index), burnedSubtitles: false };
    const data = { ...m, source, status: 'selection_rejected', window, reviewIndex: window.index,
        output: { mediaPath: null, srtPath, burnedSubtitles: false }, grounding: { sourceSha256 },
        selectionRejection: { reason: 'detail_generation_failed', sourceSha256, start: window.start, end: window.end } };
    const write = (patch = {}) => fs.writeFileSync(record.metadataPath, JSON.stringify({ ...data, ...patch }));
    write();
    return { candidate, data, write, io: { ...io, captions, record: () => candidate } };
}

test('a display-wrapped speaker score is not a speaker change', () => {
    const source = [{ start: 9, end: 11, text: '原话', speaker: 'UNKNOWN' }];
    const speech = [{ start: 0, end: 2, text: '[UNKNOWN 0. 55] 原话' }];
    expect(() => assertCandidateProjection({ start: 9, end: 11 }, speech, source)).not.toThrow();
});

test('a source-only handoff uses the verified recording with a fractional local clock and keeps upload review pending', async () => {
    const { data, candidate, io, write } = sourceCandidate();
    expect(() => ordinaryForCodex(7, candidate, data)).toThrow(/普通版/);
    const before = fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8'));
    const result = await richCommand(['--mode', '富素材精切', '--id', '7'], io);
    expect(result).toMatchObject({ status: 'needs_review', uploadAuthorized: false, existingBvid: null,
        reviewReason: 'detail_generation_failed', sourceWindow: { start: 84.125, end: 96 },
        baseline: { kind: 'source_window', mediaStart: 84.125, mediaPath: data.source.mediaPath, srtPath: candidate.srtPath },
        digests: { video: null, subtitles: expect.stringMatching(/^[a-f0-9]{64}$/u) },
        speech: [{ start: .875, end: 3.875 }, { start: 6.875, end: 11.875 }], clocks: { speech: expect.stringContaining('mediaStart') },
        context: [{ start: 80 }, { start: 85 }, { start: 91 }], audience: [{ time: 91, text: '真的？' }] });
    expect(fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8'))).toEqual(before);
    const { sourceSnapshot } = require('../../scripts/clipping/source_snapshot');
    const held = { status: 'held_before_render', preRenderHold: true, selectionRejection: undefined, preRenderSource: sourceSnapshot(data) };
    write(held);
    await expect(prepareRichAssets(7, io)).resolves.toMatchObject({ reviewReason: 'held_before_render', uploadAuthorized: false });
    write({ ...held, preRenderSource: { ...held.preRenderSource, mediaBytes: '1' } });
    await expect(prepareRichAssets(7, io)).rejects.toThrow(/已变动/);
});

test('source-only handoff fails closed on evidence, clock, recording or subtitle changes', async () => {
    const { data, candidate, io, write } = sourceCandidate();
    for (const patch of [{ sourceMediaPath: '' }, { pendingRebuild: true }, { candidateRevision: 1 }, { status: 'uploading' },
        { srtPath: data.source.srtPath }, { reviewIndex: 8 }]) {
        await expect(prepareRichAssets(7, { ...io, record: () => ({ ...candidate, ...patch }) })).rejects.toThrow();
    }
    write({ window: { ...data.window, start: 84, duration: 12 } });
    await expect(prepareRichAssets(7, io)).rejects.toThrow(/窗口/);
    write();
    await expect(prepareRichAssets(7, { ...io, captions: p => p === candidate.srtPath
        ? io.captions(p).map(row => ({ ...row, start: row.start + .1 })) : io.captions(p) })).rejects.toThrow(/时间/);
    await expect(prepareRichAssets(7, { ...io, captions: p => p === candidate.srtPath
        ? io.captions(p).map(row => ({ ...row, text: '[另一人] ' + row.text })) : io.captions(p) })).rejects.toThrow(/文字/);
    await expect(prepareRichAssets(7, { ...io, chat: async () => {
        fs.appendFileSync(data.source.mediaPath, 'changed'); return [];
    } })).rejects.toThrow(/变化/);
    fs.appendFileSync(data.source.srtPath, '\n4\n00:01:50,000 --> 00:01:52,000\n新增\n');
    await expect(prepareRichAssets(7, io)).rejects.toThrow(/原字幕证据/);
});

test('an uploaded ordinary ID yields original-clock context, current subtitles and window-only anonymized chat', async () => {
    const { record, io } = files();
    const before = fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8'));
    const info = await richCommand(['--mode', '富素材精切', '--id', '7'], io);
    expect(info).toMatchObject({ preset: 'rich_assets', clipId: 7, uploadAuthorized: false, existingBvid: 'already-posted',
        sourceWindow: { start: 84, end: 96 }, baseline: { retained: false },
        speech: [{ start: .1, end: 2, text: '已审定的字词' }],
        context: [{ id: 'R2', start: 59 }, { id: 'R3', start: 85, speaker: '主讲人' }, { id: 'R4', start: 120 }] });
    expect((info as Awaited<ReturnType<typeof prepareRichAssets>>).audience).toEqual([
        { id: 'D2', time: 84, text: '真的？' }, { id: 'D3', time: 91, text: '真的？' }]);
    expect(fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8'))).toEqual(before);
    expect(record.status).toBe('uploaded');
    expect(() => clipStyle('富素材精切')).toThrow();
    expect(() => clipStyle('rich_assets')).toThrow();
    expect(clipStyle('精切')).toBe('precision');
});

test.each([['--id', '0'], ['--id', '7,8'], ['--id', '7', '--id', '8'], ['--id', '7', '--inspect', 'file.json'],
    ['--id', '7', '--enqueue'], ['--id', '7', '--draft'], ['--id', '7', '--mode', '精切']])('rejects ambiguous inputs %j', async (...args) => {
    const { io } = files();
    await expect(richCommand(['--mode', 'rich_assets', ...args], io)).rejects.toThrow();
});

test('an explicit handoff file is exclusive and does not overwrite the original', async () => {
    const { io, record } = files();
    const target = path.join(dir, 'handoff.json');
    const args = ['--mode', 'rich_assets', '--id', '7', '--output'];
    await expect(richCommand([...args, target], io)).resolves.toMatchObject({ speech: 1, audience: 2, output: target });
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).uploadAuthorized).toBe(false);
    await expect(richCommand([...args, target], io)).rejects.toThrow(/EEXIST/);
    await expect(richCommand([...args, record.metadataPath], io)).rejects.toThrow(/EEXIST/);
    await expect(richCommand([...args, record.mediaPath], io)).rejects.toThrow(/JSON/);
});

test('the current ordinary version must have a consistent ID, subtitle clock and source binding', async () => {
    const { m, record, io } = files();
    await expect(prepareRichAssets(8, io)).rejects.toThrow(/记录/);
    expect(() => ordinaryForCodex(7, { ...record, pendingRebuild: true }, m)).toThrow(/普通版/);
    expect(() => ordinaryForCodex(7, record, { ...m, uploadId: 8 })).toThrow(/编号/);
    expect(() => ordinaryForCodex(7, record, { ...m, style: 'highlight_first' })).toThrow(/普通/);
    expect(() => ordinaryForCodex(7, record, { ...m, manualRevisionSource: {} })).toThrow(/普通/);
    expect(() => ordinaryForCodex(7, record, { ...m, window: { ...m.window, duration: 6 } })).toThrow(/连续/);
    await expect(prepareRichAssets(7, { ...io, captions: () => [{ start: 84, end: 86, text: 'x' }] })).rejects.toThrow(/时间/);
    await expect(prepareRichAssets(7, { ...io, record: () => ({ ...record, sourceMediaPath: 'another.mp4' }) })).rejects.toThrow(/媒体/);
    await expect(prepareRichAssets(7, { ...io, chat: async () => {
        fs.appendFileSync(m.source.srtPath, 'changed'); return [];
    } })).rejects.toThrow(/变化/);
    fs.writeFileSync(record.metadataPath, JSON.stringify({ ...m, renderedSubtitles: { clipId: 7, revision: 2, renderedRevision: 1 } }));
    await expect(prepareRichAssets(7, io)).rejects.toThrow(/subtitle revision/);
});

test('an auto revision can point only to its retained, continuous baseline with the matching source window', () => {
    const { record, m } = files();
    const edited = { ...m, style: 'precision', creativeResult: { status: 'edited' }, qaResult: { status: 'passed' },
        audioQa: { status: 'passed' }, editPlan: { sourceWindow: m.window }, window: { ...m.window, duration: 7 } };
    const baseline = { window: m.window, copy: { title: '底版' }, mediaPath: 'old.mp4', srtPath: 'old.srt', burnedSubtitles: true };
    expect(() => ordinaryForCodex(7, record, edited)).toThrow(/底版/);
    expect(ordinaryForCodex(7, record, { ...edited, enhancement: { baseline } })).toMatchObject({
        title: '底版', baseline: { retained: true, mediaPath: 'old.mp4' }, uploadAuthorized: false });
    expect(() => ordinaryForCodex(7, record, { ...edited, enhancement: { baseline }, sourceExpansion: {} })).toThrow(/底版/);
});

test('storyboard derives exact layer and effect onsets from a saved project, regardless of workflow envelope', async () => {
    const { io, file } = files();
    const plan = { effects: [{ id: 'M1', start: 2.5, end: 4.5, zoom: { framing: 'fill', scale: 1.7 },
        sticker: { kind: 'composition' as const, layers: [{ id: 'a', motion: 'slide', delay: .4, duration: .7 },
            { id: 'a', motion: 'pop', delay: 1, duration: 1 }] }, danmaku: { text: '两个？', style: 'bubble' },
        sound: { id: 'bubble_pop', offsetSeconds: 0 } }], assetDigests: { a: '1'.repeat(64) } };
    for (const envelope of [plan, { plan }, { creativePlan: plan }]) {
        const report = await richCommand(['--mode', '富素材精切', '--inspect', file('project.json', JSON.stringify(envelope))], io);
        expect(report).toMatchObject({ materials: ['a'], layeredShots: 1, bubblePops: 1, bubbles: 1, sounds: 1,
            shots: [{ layers: [{ at: 2.9, end: 3.6 }, { at: 3.5, end: 4.5 }], soundAt: 2.5, framing: 'fill', scale: 1.7 }] });
    }
    plan.effects[0].sticker.layers[1].duration = 3;
    expect(() => richStoryboard(plan)).toThrow(/图层/);
});
