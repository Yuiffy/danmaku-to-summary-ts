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
        fs.writeFileSync(path.join(jobs, 'success.json'), JSON.stringify({ action: 'feedback-publish', target: '99', status: 'succeeded',
            updatedAt: '2026-11-24T16:30:00.000Z' }));
        const rows = readFeedbackFailures({ root, jobsDir: jobs, registryPath: path.join(root, 'clip_upload_registry.json'), day: '2026-11-25' });
        assert.deepEqual(rows.map(row => row.id), ['42']);
        assert.equal(rows[0].reason, '投稿前 B 站同题核查未完成');
        assert.match(formatFeedbackFailures(rows, '2026-11-25'), /#42｜测试切片/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
