const fs = require('fs');
const path = require('path');

const SHANGHAI = 'Asia/Shanghai';

function shanghaiDay(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: SHANGHAI, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.filter(item => item.type !== 'literal').map(item => [item.type, item.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
    } catch {
        return fallback;
    }
}

function failureReason(lines) {
    const preferred = lines.filter(line => /失败|未完成|暂停投稿|未入队|错误|不可用/u.test(line));
    return (preferred.at(-1) || lines.at(-1) || '反馈处理失败').slice(0, 180);
}

function targetId(job) {
    return String(job?.plan?.clipId || job?.target || '').trim();
}

function readFeedbackFailures(options = {}) {
    const root = options.root || path.resolve(__dirname, '../..');
    const day = options.day || shanghaiDay(options.now || new Date());
    const jobsDir = options.jobsDir || path.join(root, 'data/runtime/admin/jobs');
    const registry = readJson(options.registryPath || path.join(root, 'data/runtime/clip_upload_registry.json'), { clips: {} });
    const latest = new Map();
    if (!fs.existsSync(jobsDir)) return [];
    for (const name of fs.readdirSync(jobsDir)) {
        if (!name.endsWith('.json')) continue;
        const job = readJson(path.join(jobsDir, name), null);
        if (!job || !['feedback-publish', 'campaign-feedback-publish'].includes(job.action)
            || !['failed', 'succeeded'].includes(job.status)) continue;
        const failedAt = job.updatedAt || job.createdAt;
        if (shanghaiDay(failedAt) !== day) continue;
        const id = targetId(job);
        const old = latest.get(id);
        if (!old || Date.parse(failedAt) > Date.parse(old.updatedAt || old.createdAt)) latest.set(id, job);
    }
    const failures = [];
    for (const [id, job] of latest) {
        if (job.status !== 'failed') continue;
        const lines = String(job.output || '').split(/\r?\n/u).map(line => line.replace(/\s+/gu, ' ').trim()).filter(Boolean);
        if (lines.at(-1)?.startsWith('已确认 B 站存在同题成片，已执行支持并暂停投稿：')) continue;
        failures.push({ id, action: job.action, failedAt: job.updatedAt || job.createdAt,
            title: String(registry.clips?.[id]?.title || job.plan?.title || '').trim(),
            reason: failureReason(lines), note: String(job.note || '').trim() });
    }
    return failures.sort((a, b) => String(a.failedAt).localeCompare(String(b.failedAt)) || a.id.localeCompare(b.id));
}

function formatFeedbackFailures(failures, day) {
    if (!failures.length) return `> 反馈失败切片（${day}）：无`;
    const lines = [`> 反馈失败切片（${day}，${failures.length} 条）`];
    for (const item of failures) {
        const title = item.title ? `｜${item.title.slice(0, 80)}` : '';
        lines.push(`- #${item.id || '未知'}${title}：${item.reason}`);
    }
    return lines.join('\n');
}

module.exports = { formatFeedbackFailures, readFeedbackFailures, shanghaiDay };
