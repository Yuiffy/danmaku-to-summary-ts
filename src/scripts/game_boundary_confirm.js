#!/usr/bin/env node
/**
 * Close the loop after a human watched the boundary review clips.
 *
 * The pipeline refuses to invent boundary evidence, so a person settles it here:
 * the automatic verdict is moved aside intact (`automaticVerdict`) and the chosen
 * window is recorded as an operator decision naming the clips that were reviewed.
 * With --run (the default) the recording is rendered and, when auto upload is on,
 * queued — so a confirmed boundary ends in a submission instead of a dead plan.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function parseArgs(argv) {
    const options = { run: true, openMinutes: 15, closeMinutes: 20 };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--no-run') options.run = false;
        else if (arg === '--run') options.run = true;
        else if (arg === '--dry-run') options.dryRun = true;
        else if (arg === '--help' || arg === '-h') options.help = true;
        else if (arg.startsWith('--')) {
            const key = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
            const value = argv[index + 1];
            if (value && !value.startsWith('--')) { options[key] = value; index += 1; }
            else options[key] = true;
        } else if (!options.media) options.media = arg;
    }
    return options;
}

function usage() {
    return [
        'usage: node src/scripts/game_boundary_confirm.js --media <recording.flv> [options]',
        '',
        '  --media <path>        原始录制',
        '  --clips <ids>         已人工复核的片段 ID（逗号分隔，如 5462,5463），写进裁定记录',
        '  --note <text>         人工确认说明（必填语义，默认按片段自动生成）',
        '  --event <ids>         只处理指定事件，默认处理所有未定事件',
        '  --open-minutes <n>    复核开场窗口，默认 15（仅用于记录 reviewedWindows）',
        '  --close-minutes <n>   复核收尾窗口，默认 20',
        '  --no-run              只写裁定，不渲染',
        '  --dry-run             只打印将要写入的裁定'
    ].join('\n');
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help || !options.media) { console.log(usage()); return options.help ? 0 : 2; }
    const mediaPath = path.resolve(String(options.media));
    if (!fs.existsSync(mediaPath)) throw new Error(`media not found: ${mediaPath}`);
    const root = require('./config-loader').getConfig();
    const config = require('./clipping/stream_game_plan').getGameConfig(root);
    const files = require('./clipping/stream_game_clipper').pathsFor(mediaPath, root, config);
    if (!fs.existsSync(files.plan)) throw new Error(`no game plan at ${files.plan}`);
    const plan = JSON.parse(fs.readFileSync(files.plan, 'utf8'));
    const clipIds = String(options.clips || '').split(',').map(value => Number(value.trim())).filter(Number.isFinite);
    const openSeconds = Math.max(60, (Number(options.openMinutes) || 15) * 60);
    const closeSeconds = Math.max(60, (Number(options.closeMinutes) || 20) * 60);
    const note = String(options.note || '').trim()
        || `用户人工观看边界复核片段${clipIds.length ? `（${clipIds.join('、')}）` : ''}后确认边界可接受，要求据此投稿。`;
    const eventFilter = String(options.event || '').split(',').map(value => value.trim()).filter(Boolean);

    const changed = [];
    for (const event of plan.events || []) {
        if (eventFilter.length && !eventFilter.includes(String(event.id))) continue;
        const verification = event.verification || {};
        if (verification.decision === 'keep' && verification.operatorBoundaryReview) continue;
        if (verification.decision === 'keep') continue;
        const start = Number(event.start), end = Number(event.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const record = {
            version: verification.version || 4,
            protocolVersion: verification.protocolVersion || 14,
            decision: 'keep',
            reason: `人工边界裁定：${note} 选定窗口 ${start}-${end}（原窗口未调整）。`,
            start, end, startObserved: true, endObserved: true, publicCopySupported: true,
            verificationKind: verification.verificationKind || 'operator_confirmed',
            automaticVerdict: {
                decision: verification.decision || 'uncertain',
                reason: verification.reason || '',
                preparationIssue: verification.preparationIssue || null,
                evidenceDirectory: verification.evidenceDirectory || null,
                supersededBy: 'operatorBoundaryReview',
                supersededAt: new Date().toISOString()
            },
            operatorBoundaryReview: {
                version: 1, authority: 'explicit_user_request', method: 'operator_confirmed_boundary',
                decidedAt: new Date().toISOString(), decidedBy: 'user',
                reviewedClipIds: clipIds,
                reviewedWindows: [{ start, end: Math.min(end, start + openSeconds) }, { start: Math.max(start, end - closeSeconds), end }],
                selectedWindow: { start, end }, note
            }
        };
        changed.push({ eventId: event.id, start, end, from: verification.decision || 'uncertain' });
        if (options.dryRun) continue;
        event.verification = record;
        event.startObserved = true;
        event.endObserved = true;
        event.reviewIssues = (event.reviewIssues || []).filter(issue => !['start_boundary_unconfirmed', 'end_boundary_unconfirmed'].includes(issue));
    }

    if (!changed.length) { console.log('没有需要人工裁定的边界：计划里的事件都已是明确判定。'); return 0; }
    for (const item of changed) console.log(`[${item.eventId}] ${item.from} → keep  ${item.start}-${item.end}`);
    if (options.dryRun) { console.log('(dry-run) 未写入计划'); return 0; }

    const backupDir = path.resolve(__dirname, '../../temp/game-boundary-confirm');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
    fs.copyFileSync(files.plan, path.join(backupDir, `${path.basename(files.directory)}-${stamp}-PLAN.json`));
    fs.writeFileSync(files.plan, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    console.log(`已写入 ${changed.length} 条人工边界裁定；原计划备份在 ${backupDir}`);

    if (!options.run) { console.log('未渲染（--no-run）。'); return 0; }
    const args = [path.join(__dirname, 'stream_game_clips.js'), 'run', '--media', mediaPath];
    const source = plan.source || {};
    if (source.srtPath) args.push('--srt', source.srtPath);
    if (source.xmlPath) args.push('--xml', source.xmlPath);
    console.log('开始渲染…');
    const output = execFileSync(process.execPath, args, {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'production' }
    });
    console.log(output.trim().split('\n').slice(-12).join('\n'));
    return 0;
}

if (require.main === module) {
    try { process.exitCode = main(); }
    catch (error) { console.error(`[ERROR] ${error.message}`); process.exitCode = 1; }
}

module.exports = { usage };
