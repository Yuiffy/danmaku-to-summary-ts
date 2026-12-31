/** One preflight and opt-in registration for finished local edits. No publish actions. */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { EditOptions, exportDigests, prepareCollabReview, readReviewFile } from './prepareCollabReview';

type ImportPending = (manifest: string) => void;
type Draft = { file: string; data: Record<string, any>; editorial?: boolean };
const help = 'npm run clips:register -- --input <成片目录、RESULT.json 或单源待审 JSON> [--apply]\n'
    + '默认只检查。--apply 仅登记 Web 待审编号，不投稿。目录可含多个独立成片子目录。\n'
    + '单条可补 --title --description --cover-text --cover --plan --timeline --dossier，整批可用 --source --tags --prefix。';

function importPending(file: string) {
    const result = spawnSync('python', ['src/scripts/clip_upload_registry.py', 'import-json',
        '--manifest', file, '--include-pending', '--new-only'], { windowsHide: true, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('登记未完成。请核对上面的原因，未请求投稿。');
}

function exportsAt(input: string) {
    if (!statSync(input).isDirectory()) return [input];
    const single = join(input, 'RESULT.json');
    if (existsSync(single)) return [single];
    const files = readdirSync(input, { withFileTypes: true }).filter(p => p.isDirectory())
        .map(p => join(input, p.name, 'RESULT.json')).filter(p => existsSync(p))
        .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
    if (!files.length) throw new Error('未找到 RESULT.json，请指定成片目录或单源待审文件');
    return files;
}

function checkDestination(file: string, data: unknown) {
    if (existsSync(file) && !isDeepStrictEqual(readReviewFile(file), data)) {
        throw new Error('已有另一版登记或反馈，未覆盖 ' + file);
    }
}

function createOnce(file: string, data: unknown) {
    checkDestination(file, data);
    if (!existsSync(file)) writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}

export function registerEdit(args: string[], register: ImportPending = importPending) {
    const { values: v } = parseArgs({ args, options: {
        input: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' },
        title: { type: 'string' }, description: { type: 'string' }, 'cover-text': { type: 'string' },
        cover: { type: 'string' }, source: { type: 'string' }, tags: { type: 'string' }, prefix: { type: 'string' },
        plan: { type: 'string' }, timeline: { type: 'string' }, dossier: { type: 'string' }
    } });
    if (v.help) { console.log(help); return; }
    if (!v.input) throw new Error(help);
    const input = resolve(v.input), files = exportsAt(input);
    const options: EditOptions = { ...v, coverText: v['cover-text'] };
    if (files.length > 1 && [v.title, v.description, v['cover-text'], v.cover, v.plan, v.timeline, v.dossier].some(x => x !== undefined)) {
        throw new Error('每条的文案、封面和镜头证据不能整批覆盖，请指定单条成片目录');
    }
    const issues: string[] = [], drafts: Draft[] = [], digest = exportDigests();
    const media = new Set<string>();
    for (const [i, file] of files.entries()) {
        try {
            const row = readReviewFile(file);
            if (row.mode === 'local_review' && row.edlPath) {
                if (files.length !== 1 || Object.keys(v).some(k => !['input', 'apply'].includes(k))) {
                    throw new Error('单源精切直接使用待审 JSON 内文案和素材，请单独指定该文件');
                }
                const { prepareEditorialReview } = require('./prepareEditorialReview');
                prepareEditorialReview(file, !!v.apply, true);
                drafts.push({ file, data: row, editorial: true });
                continue;
            }
            const data = prepareCollabReview(file, i + 1, options, digest);
            const key = resolve(data.output.mediaPath);
            if (media.has(key)) throw new Error('同批成片文件重复');
            media.add(key);
            const target = data.output.metadataPath;
            if (v.apply) checkDestination(target, data);
            drafts.push({ file: target, data });
        } catch (error) {
            issues.push(basename(dirname(file)) + ' / ' + basename(file) + ' — ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    if (issues.length) throw new Error('未登记，请核对以下项目：\n' + issues.join('\n'));
    const clips = drafts.map(d => ({ metadataPath: d.file, reviewIndex: d.data.reviewIndex || 1 }));
    const manifest = drafts.length === 1 ? drafts[0].file : join(input, 'WEB_REVIEW_MANIFEST.json');
    if (v.apply) {
        if (drafts.length > 1) checkDestination(manifest, { clips });
        for (const draft of drafts) {
            if (!draft.editorial) createOnce(draft.file, draft.data);
        }
        if (drafts.length > 1) createOnce(manifest, { clips });
        register(manifest);
    }
    return { status: v.apply ? 'registered_pending' : 'checked', count: drafts.length,
        titles: drafts.map(d => d.data.copy.title), uploadAuthorized: false };
}

if (require.main === module) {
    try {
        const result = registerEdit(process.argv.slice(2));
        if (result) console.log(JSON.stringify(result));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2;
    }
}
