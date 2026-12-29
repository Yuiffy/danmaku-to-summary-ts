import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { registerEdit } from './registerEdit';
import { readReviewFile } from './prepareCollabReview';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const hash = (p: string) => sha(fs.readFileSync(p));
const cue = '1\n00:00:00,000 --> 00:00:01,000\n出发\n';
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-edit-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
function put(file: string, content: string | object) {
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}
function render(name: string, embedded = false) {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    const file = (key: string, value: string | object) => put(path.join(root, key), value);
    const sources = ['host', 'peer'].map((id, i) => ({ id, roomId: String(i + 1), name: i ? '队友' : '小岁',
        mediaPath: file(id + '.flv', id), srtPath: file(id + '.srt', cue) }));
    const evidence = { type: 'collab_evidence', session: { primaryId: 'host', sources },
        files: sources.flatMap(s => [s.mediaPath, s.srtPath].map(p => ({ path: p, sha256: hash(p) }))),
        media: { host: { duration: 5 }, peer: { duration: 5 } } };
    const sourceBinding = sha(JSON.stringify(evidence)), dossier = file('DOSSIER.json', { ...evidence, sha256: sourceBinding });
    const shots = sources.map((s, i) => ({ sourceId: s.id, start: i, end: i + 1, overlays: [] }));
    const plan = { dossierSha256: sourceBinding, shots }, planPath = file('PLAN.json', plan);
    const media = file('cut.mp4', 'render' + name), srt = file('cut.srt', cue), cover = file('封面.jpg', 'cover');
    const base = { status: 'pending_review', uploadReady: false, title: '【小岁】一起出发' + name, description: '一起出发' };
    if (embedded) {
        file('RESULT.json', { ...base, type: 'collab_revision', version: 1, plan, planPath, planSha256: hash(planPath),
            dossier, dossierSha256: sourceBinding, timeline: { duration: 2, shots: shots.map((s, i) => ({ ...s, outputStart: i })) },
            checks: { fullDecode: 'passed', duration: 2, audioPreservation: 'passed', sourceBindings: 'passed' },
            output: { mediaPath: media, srtPath: srt, mediaSha256: hash(media), srtSha256: hash(srt), burnedSubtitles: true } });
    } else {
        file('剪辑时间线.json', { caption: '出发', duration: 2,
            sourcePaths: Object.fromEntries(sources.map(s => [s.id, s.mediaPath])),
            reviewedSubs: Object.fromEntries(sources.map(s => [s.id, s.srtPath])),
            shots: shots.map((s, i) => ({ k: s.sourceId, a: i, b: i + 1, start: i, end: i + 1 })) });
        file('RESULT.json', { ...base, media, sha256: hash(media), srtSha256: hash(srt), clips: 2, duration: 2,
            fullDecode: 'passed', dossier, sourceBinding });
    }
    return { srt, media, cover, root, planPath, draft: path.join(root, 'COLLAB_REVIEW.json') };
}

test('a batch check is read-only and registration reserves pending reviews in numeric order', () => {
    const second = render('10'), first = render('2'), importer = jest.fn();
    expect(registerEdit(['--input', dir], importer)).toMatchObject({ status: 'checked', count: 2, uploadAuthorized: false });
    expect(importer).not.toHaveBeenCalled();
    expect(fs.existsSync(first.draft)).toBe(false);
    registerEdit(['--input', dir, '--tags', '小岁,联动', '--apply'], importer);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(readReviewFile(importer.mock.calls[0][0]).clips).toEqual([
        { metadataPath: first.draft, reviewIndex: 1 }, { metadataPath: second.draft, reviewIndex: 2 }]);
    expect(readReviewFile(first.draft)).toMatchObject({ qaRequired: true, uploadReady: false, publicCopyPending: true,
        copy: { title: '一起出发2', tags: ['小岁', '联动'] }, upload: { prefix: '【小岁】' }, window: { start: 0, end: 2 },
        output: { srtPath: first.srt, burnedSubtitles: true, mediaPath: first.media },
        collab: { burnedSubtitles: { mode: 'burned', path: first.srt, sha256: hash(first.srt) } } });
    const changed = readReviewFile(first.draft);
    changed.copy.title = '用户的选题';
    put(first.draft, changed);
    expect(() => registerEdit(['--input', dir, '--apply'], importer)).toThrow(/未覆盖/u);
    expect(readReviewFile(first.draft).copy.title).toBe('用户的选题');
    expect(importer).toHaveBeenCalledTimes(1);
});

test('all missing files and changed inputs are reported before writing a batch', () => {
    const a = render('1'), b = render('2'), importer = jest.fn();
    fs.unlinkSync(a.cover); fs.unlinkSync(a.srt); put(b.media, 'changed');
    expect(() => registerEdit(['--input', dir, '--apply'], importer)).toThrow(/烧录字幕.*封面.*\n.*视频与导出记录不符/u);
    expect(importer).not.toHaveBeenCalled();
    expect([a.draft, b.draft].some(p => fs.existsSync(p))).toBe(false);
});

test('the native render result supplies its plan and timeline, with immutable shot checks', () => {
    const x = render('1', true), importer = jest.fn();
    const args = ['--input', x.root, '--cover-text', '出发', '--apply'];
    registerEdit(args, importer);
    expect(importer).toHaveBeenCalledWith(x.draft);
    expect(readReviewFile(x.draft).source.inputs).toHaveLength(2);
    const plan = readReviewFile(x.planPath);
    plan.shots[0].end += .5; put(x.planPath, plan);
    expect(() => registerEdit(args, importer)).toThrow(/内嵌镜头方案/u);
    expect(importer).toHaveBeenCalledTimes(1);
});

test('a local editorial draft derives duplicated fields only from its verified export', () => {
    const folder = path.join(dir, 'export');
    fs.mkdirSync(folder);
    const source = put(path.join(dir, '录制-123-20250101-135900-1-host.flv'), 'source');
    const srtPath = put(path.join(dir, 'host.srt'), cue), xmlPath = put(path.join(dir, 'host.xml'), '<i/>');
    const media = put(path.join(folder, 'cut.mp4'), 'video'), srt = put(path.join(folder, 'cut.srt'), cue);
    const cover = put(path.join(folder, 'cut_cover.jpg'), 'cover');
    const edlPath = put(path.join(folder, 'cut.edl.json'), {
        source, sourceBytes: fs.statSync(source).size, sourceMtime: fs.statSync(source).mtimeMs,
        srtSha256: hash(srtPath), xmlSha256: hash(xmlPath), cover: '出发',
        editorial: { version: 1, mode: 'editorial', sourceId: path.basename(source), sourceWindow: { start: 0, end: 3 },
            keep: [{ start: 0, end: 1 }] },
        timeline: { duration: 1, keep: [{ start: 0, end: 1, speed: 1 }] }
    });
    const checked = put(path.join(folder, 'cut.verification.json'), {
        fullDecode: 'passed', duration: 1, seamsFlagged: 0, seamsChecked: 0, cueCount: 1,
        sourceWindows: [{ at: .1, source: .1, corr: 1, offsetMs: 0 }],
        hashes: Object.fromEntries([edlPath, media, srt].map(p => [path.basename(p), hash(p)])) });
    put(path.join(dir, 'SHA256SUMS.txt'), [checked, edlPath, media, srt, cover].map(
        p => hash(p) + '  export/' + path.basename(p)).join('\n'));
    const draft = put(path.join(folder, 'pending.json'), { mode: 'local_review', edlPath: 'cut.edl.json',
        source: { srtPath: '../host.srt', xmlPath: '../host.xml' }, copy: { title: '一起出发', description: '打包出发' },
        output: { burnedSubtitles: true } });
    const importer = jest.fn(), args = ['--input', draft];
    const before = hash(draft);
    registerEdit(args, importer);
    expect(hash(draft)).toBe(before);
    registerEdit([...args, '--apply'], importer);
    expect(importer).toHaveBeenCalledWith(draft);
    expect(readReviewFile(draft)).toMatchObject({ uploadReady: false, roomId: '123', qaRequired: true, status: 'pending_review',
        source: { mediaPath: source, srtPath, xmlPath },
        manualRevisionSource: { kind: 'verified_editorial' }, window: { start: 0, end: 3, duration: 1 },
        output: { mediaPath: media, srtPath: srt, coverPath: cover, metadataPath: draft, duration: 1 },
        copy: { coverText: '出发', tags: ['直播切片'] } });
    put(draft, { ...readReviewFile(draft), window: { start: 1, end: 3, duration: 1 } });
    expect(() => registerEdit(args, importer)).toThrow(/timeline/u);
});
