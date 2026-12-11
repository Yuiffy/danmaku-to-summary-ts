#!/usr/bin/env node
/**
 * Turn a "game boundary still uncertain" plan into the exact material a human needs
 * to settle it: one opening window and one closing window per unresolved session,
 * cut through the manual clip queue so they show up in the admin UI with subtitles.
 *
 * Nothing here decides anything. It only makes the pending decision cheap to review.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const QUEUE_SCRIPT = path.join(__dirname, 'manual_clip_queue.js');

function parseArgs(argv) {
    const options = { openMinutes: 15, closeMinutes: 20 };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--run') options.run = true;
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
        'usage: node src/scripts/game_review_package.js --media <recording.flv> [options]',
        '',
        '  --media <path>          原始录制（与 stream_game_clips 中的 PLAN.json 同源）',
        '  --open-minutes <n>      开场复核窗口长度，默认 15',
        '  --close-minutes <n>     收尾复核窗口长度，默认 20',
        '  --run                   立即排队切出（默认只登记队列任务）',
        '  --dry-run               只打印将要创建的片段，不写队列',
        '  --note <text>           附加到片段的说明'
    ].join('\n');
}

function clock(seconds) {
    const n = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const HOLDS = /Game media review unresolved|would omit visible live gameplay|has not been independently verified|remain(?:s)? uncertain|needs clarification/u;

function unresolvedSessions(plan) {
    return (plan.events || []).filter(event => {
        const verification = event.verification || {};
        if (verification.decision === 'keep' && verification.operatorBoundaryReview) return false;
        if (verification.decision === 'keep') return false;
        return verification.decision === 'uncertain'
            || verification.automaticVerdict?.decision === 'uncertain'
            || HOLDS.test(String(verification.preparationIssue || verification.reason || ''));
    });
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help || !options.media) { console.log(usage()); return options.help ? 0 : 2; }
    const mediaPath = path.resolve(String(options.media));
    if (!fs.existsSync(mediaPath)) throw new Error(`media not found: ${mediaPath}`);
    const loader = require('./config-loader');
    const root = loader.getConfig();
    const config = require('./clipping/stream_game_plan').getGameConfig(root);
    const files = require('./clipping/stream_game_clipper').pathsFor(mediaPath, root, config);
    if (!fs.existsSync(files.plan)) throw new Error(`no game plan at ${files.plan}; run game:clips plan first`);
    const plan = JSON.parse(fs.readFileSync(files.plan, 'utf8'));
    const sessions = unresolvedSessions(plan);
    if (!sessions.length) { console.log('没有待人工确认的游戏边界：本场计划里的事件都已有明确判定。'); return 0; }

    const openSeconds = Math.max(60, (Number(options.openMinutes) || 15) * 60);
    const closeSeconds = Math.max(60, (Number(options.closeMinutes) || 20) * 60);
    const date = String(plan.recordedAt || path.basename(path.dirname(files.directory))).slice(0, 16);
    const games = new Map((config.games || []).map(game => [game.id, game.name]));
    const catalogName = Array.isArray(plan.catalogEvidence?.games) ? plan.catalogEvidence.games[0] : '';
    const titleName = String(plan.streamTitle || '').replace(/_merged(?:_best_effort)?$/u, '').trim();
    const additions = [];
    for (const session of sessions) {
        const verification = session.verification || {};
        const start = Number(verification.start ?? session.start), end = Number(verification.end ?? session.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const gameName = games.get(session.gameId) || catalogName || titleName || '游戏';
        const windows = [
            { kind: '开场', from: start, to: Math.min(end, start + openSeconds) },
            { kind: '收尾', from: Math.max(start, end - closeSeconds), to: end }
        ];
        for (const window of windows) {
            if (window.to - window.from < 30) continue;
            additions.push({
                mediaPath, start: window.from, end: window.to, gameName,
                title: `游戏边界复核｜${date} ${gameName} ${window.kind}`,
                description: [
                    `这是《${gameName}》${date} 场次的${window.kind}片段，用于人工确认投稿边界，不是投稿成品。`,
                    `原计划窗口：${clock(start)} – ${clock(end)}（${Math.round((end - start) / 60)} 分钟）。`,
                    `本片段区间：${clock(window.from)} – ${clock(window.to)}。`,
                    options.note ? String(options.note) : '',
                    '确认边界可接受后再回到游戏流程继续渲染投稿。'
                ].filter(Boolean).join('\n')
            });
        }
    }
    if (!additions.length) { console.log('待确认事件没有可切出的有效区间。'); return 0; }

    const ids = [];
    for (const item of additions) {
        console.log(`[${clock(item.start)} – ${clock(item.end)}] ${item.title}`);
        if (options.dryRun) continue;
        const output = execFileSync(process.execPath, [QUEUE_SCRIPT, 'add',
            '--media', item.mediaPath,
            '--start', String(item.start.toFixed(2)),
            '--end', String(item.end.toFixed(2)),
            '--title', item.title,
            '--description', item.description,
            '--recorded-at', date,
            '--stream-title', String(plan.streamTitle || ''),
            '--no-notify'
        ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
        const match = /mcq-\d+/u.exec(output);
        if (match) ids.push(match[0]);
        console.log(output.trim().split('\n').slice(-1)[0]);
    }
    if (!options.dryRun) {
        console.log(`\n已登记 ${ids.length} 个复核片段：${ids.join(', ')}`);
        if (options.run) {
            for (let index = 0; index < ids.length; index += 1) {
                execFileSync(process.execPath, [QUEUE_SCRIPT, 'worker', '--once'], { stdio: 'inherit' });
            }
            console.log('\n复核片段已切出，可在管理后台查看：http://127.0.0.1:3000');
        } else {
            console.log('下一步切出片段：node src/scripts/manual_clip_queue.js worker --once');
        }
        console.log(`确认边界后继续投稿：node src/scripts/game_boundary_confirm.js --media "${mediaPath}" --clips <片段ID,...> --note "人工复核通过"`);
    }
    return 0;
}

if (require.main === module) {
    try { process.exitCode = main(); }
    catch (error) { console.error(`[ERROR] ${error.message}`); process.exitCode = 1; }
}

module.exports = { unresolvedSessions, usage };
