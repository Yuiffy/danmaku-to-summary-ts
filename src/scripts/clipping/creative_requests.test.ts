import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
const { createCreativeRequests } = require('./creative_requests');

test.each([
    ['log_only', 'gpt-6.2-sol', 'gpt-6.2-sol'],
    ['log_only', undefined, 'gpt-6-luna'],
    ['enforce', 'gpt-6.2-sol', 'gpt-6-luna']
])('only explicit story repairs on a compatible budget change model (%s, %s)', async (mode, storyRepairModel, expected) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-model-'));
    const requestStage = jest.fn().mockResolvedValue({ text: '{"keep":[]}', meta: {} });
    const settings = { stageDefaults: { provider: 'daiYu', model: 'gpt-6-luna' },
        creative: { storyRepairModel }, budget: { mode } };
    const request = createCreativeRequests({ compact: true, options: {}, baseline: { window: { index: 1 } },
        settings, scratch, logs: [], info: {}, dependencies: { requestStage }, getState: () => ({}) });
    try {
        for (const stage of ['story', 'story-compact', 'story-qa-repair', 'story-qa-final']) await request(stage, 'keep', 'text');
        expect(requestStage.mock.calls.map(([config]) => config.model)).toEqual(['gpt-6-luna', expected, expected, 'gpt-6-luna']);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
