const fs = require('fs');
const path = require('path');

const REVIEW_HOLDS = [
    { test: /Game media review unresolved|would omit visible live gameplay|has not been independently verified/u, label: '🎮 游戏回边界待人工复核' },
    { test: /Viewing boundaries remain unresolved|Viewing work names remain unresolved/iu, label: '📺 同步视听待人工复核' },
    { test: /matching completed summary activity timeline is not ready/u, label: '🎵 歌切缺概要时间轴' },
    { test: /Activity media verification HTTP 400/u, label: '🧪 游戏画面复核被内容审核拦截' }
];

function readPayload(entry) {
    try {
        return JSON.parse(fs.readFileSync(entry.payloadPath, 'utf8'));
    } catch {
        return null;
    }
}

function clamp(text, limit) {
    const value = String(text || '').replace(/\s+/gu, ' ').trim();
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function recordedDate(entry, payload) {
    const fromContext = payload?.context?.recordedAt || payload?.recordedAt;
    if (fromContext) return String(fromContext).slice(0, 16);
    const match = /(20\d{2})[_-](\d{2})[_-](\d{2})/u.exec(String(entry.payloadPath || ''));
    return match ? `${match[1]}-${match[2]}-${match[3]}` : '未知日期';
}

function recordingLabel(entry, payload) {
    const mediaPath = payload?.originalMediaPath || payload?.processedMediaPath || '';
    const base = path.basename(String(mediaPath)).replace(/\.(?:flv|mp4|mkv)$/iu, '');
    if (base) return base;
    const fromPayload = path.basename(String(entry.payloadPath || '')).replace(/_background_clips_.*$/u, '');
    return fromPayload || '未知场次';
}

function labelFor(message) {
    const hit = REVIEW_HOLDS.find(rule => rule.test.test(message));
    return hit ? hit.label : '❌ 后台切片失败';
}

function nextSteps(message, entry, payload) {
    const mediaPath = String(payload?.originalMediaPath || payload?.processedMediaPath || '').trim();
    const lines = [];
    if (/Game media review unresolved|would omit visible live gameplay|has not been independently verified/u.test(message) && mediaPath) {
        lines.push('生成边界复核片段，然后到管理后台人工看：');
        lines.push(`\`node src/scripts/game_review_package.js --media "${mediaPath}"\``);
    }
    if (/Viewing boundaries remain unresolved|Viewing work names remain unresolved/iu.test(message) && mediaPath) {
        lines.push('同步视听需先补片名或人工边界：');
        lines.push(`\`node src/scripts/stream_activity_clips.js edit-watch --media "${mediaPath}"\``);
    }
    lines.push(`重试：\`npx tsx src/scripts/background_clip_recovery.ts retry --ids ${entry.jobId} --note "已处理"\``);
    return lines;
}

function buildMarkdown(entry, error, logPath) {
    const payload = readPayload(entry);
    const message = String(error?.message || entry.lastError || error || '');
    const mixed = entry.heldStages && Object.keys(entry.heldStages).length && entry.failureKind !== 'review_hold';
    const label = mixed ? '❌ 后台切片重试耗尽，另有阶段待复核' : labelFor(message);
    const stages = { own: '趣味切片', songs: '歌切', games: '游戏', watch: '同步视听' };
    const details = error?.stageErrors instanceof Map && error.stageErrors.size > 1
        ? [...error.stageErrors].map(([key, reason]) => {
            const status = entry.heldStages?.[key] ? '待复核' : '失败';
            return `> ${stages[key] || key}${status}，${clamp(reason?.message || reason, 120)}`;
        }) : [`> 原因：${clamp(message, 220)}`];
    const date = recordedDate(entry, payload);
    const name = recordingLabel(entry, payload);
    const lines = [
        `## ${label}`,
        `> 日期：${date}`,
        `> 场次：${clamp(name, 60)}`,
        ...details
    ];
    if (entry.attempts) lines.push(`> 尝试：${entry.attempts} 次后停止自动重试`);
    if (logPath) lines.push(`> 日志：${clamp(logPath, 120)}`);
    lines.push('', ...nextSteps(message, entry, payload));
    return lines.join('\n');
}

async function notifyFailedJob({ entry, error, logPath }) {
    let config;
    try {
        config = require('./config-loader').getConfig();
    } catch {
        return false;
    }
    const webhookUrl = String(config?.wechatWork?.webhookUrl || '').trim();
    if (!webhookUrl || config?.wechatWork?.enabled === false) return false;
    const content = buildMarkdown(entry || {}, error, logPath);
    try {
        return await require('./wechat_work_markdown').sendWeChatMarkdown(webhookUrl, content);
    } catch {
        return false;
    }
}

module.exports = { notifyFailedJob, buildMarkdown, labelFor };
