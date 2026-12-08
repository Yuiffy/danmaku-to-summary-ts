const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { formatFeedbackFailures, readFeedbackFailures, shanghaiDay } = require('../src/scripts/feedback_failure_report');

test('uses Shanghai calendar days and reports the latest failed feedback per clip', () => {
    assert.equal(shanghaiDay('2026-11-24T16:30:00.000Z'), '2026-11-25');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-failures-'));
    try {
        const jobs = path.join(root, 'jobs'); fs.mkdirSync(jobs);
        fs.writeFileSync(path.join(root, 'clip_upload_registry.json'), JSON.stringify({ clips: { '42': { title: '测试切片' } } }));
        fs.writeFileSync(path.join(jobs, 'old.json'), JSON.stringify({ action: 'feedback-publish', target: '42', status: 'failed',
            updatedAt: '2026-11-24T16:00:00.000Z', output: '旧失败' }));
        fs.writeFileSync(path.join(jobs, 'new.json'), JSON.stringify({ action: 'feedback-publish', target: '42', status: 'failed',
            updatedAt: '2026-11-24T16:30:00.000Z', output: '投稿前 B 站同题核查未完成' }));
        fs.writeFileSync(path.join(jobs, 'failed-before-retry.json'), JSON.stringify({ action: 'feedback-publish', target: '99', status: 'failed',
            updatedAt: '2026-11-24T16:00:00.000Z', output: '初次制作失败' }));
        fs.writeFileSync(path.join(jobs, 'success.json'), JSON.stringify({ action: 'feedback-publish', target: '99', status: 'succeeded',
            updatedAt: '2026-11-24T16:30:00.000Z' }));
        fs.writeFileSync(path.join(jobs, 'covered.json'), JSON.stringify({ action: 'feedback-publish', target: '43', status: 'failed',
            updatedAt: '2026-11-24T16:30:00.000Z',
            output: '\n正在制作成片\n\n已确认 B 站存在同题成片，已执行支持并暂停投稿：同一段翻牌游戏\n' }));
        fs.writeFileSync(path.join(jobs, 'failed-after-coverage.json'), JSON.stringify({
            action: 'campaign-feedback-publish', target: 'campaign-id', plan: { clipId: '44' }, status: 'failed',
            updatedAt: '2026-11-24T16:40:00.000Z',
            output: '已确认 B 站存在同题成片，已执行支持并暂停投稿：旧记录\n入队命令执行失败' }));
        const rows = readFeedbackFailures({ root, jobsDir: jobs, registryPath: path.join(root, 'clip_upload_registry.json'), day: '2026-11-25' });
        assert.deepEqual(rows.map(row => row.id), ['42', '44']);
        assert.equal(rows[0].reason, '投稿前 B 站同题核查未完成');
        assert.equal(rows[1].reason, '入队命令执行失败');
        assert.match(formatFeedbackFailures(rows, '2026-11-25'), /#42｜测试切片/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
