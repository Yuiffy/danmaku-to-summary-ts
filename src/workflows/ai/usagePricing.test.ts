import { mediaUsage, recordAiUsage, runClipUsage, hasUsageRun } from './usage';
import { estimateRequest, summarizeEstimates } from './usagePricing';

const model = 'gpt-6.3-astra';
test('price total tokens once including audio, reasoning, reads and short/long cache writes', () => {
    const usage = mediaUsage({ input_tokens: 10000, output_tokens: 2000, input_tokens_details: { audio_tokens: 4500,
        cached_tokens: 2000, cache_write_tokens: 2000, cache_write_tokens_details: { ttl_30m_tokens: 1500, ttl_12h_tokens: 500 } },
        output_tokens_details: { reasoning_tokens: 1000 } });
    expect(usage).toMatchObject({ inputAudioTokens: 4500, reasoningTokens: 1000, cacheWrite12hTokens: 500 });
    expect(estimateRequest({ model, ...usage }).estimatedUsd).toBe(.1538);
    expect(estimateRequest({ model, ...usage, promptTokens: 272001 }).estimatedUsd).toBe(4.459616);
    expect(estimateRequest({ model, ...usage, promptTokens: 272000 }).estimatedUsd).toBe(2.2498);
    expect(estimateRequest({ model, ...usage, cacheWriteTokens: 2001 }).estimatedUsd).toBeNull();
    expect(estimateRequest({ model, ...usage, cachedTokens: 8001 }).estimatedUsd).toBeNull();
    expect(estimateRequest({ model, promptTokens: 3584, completionTokens: 10 })).toMatchObject({ estimatedUsd: .029072, cachePricingAssumed: true });
});
test('unknown, partial, duplicate and unstarted attempts do not turn into a settled estimate', async () => {
    const onUsage = jest.fn();
    expect(hasUsageRun()).toBe(false);
    const result = await runClipUsage({ kind: 'own', directory: 'test', mediaPath: 'clip', onUsage,
        io: { read: () => null, write: () => {}, id: () => 'run1' } }, async () => {
        expect(hasUsageRun()).toBe(true);
        const attempt = { model, promptTokens: 100, completionTokens: 1, responseId: 'one' };
        recordAiUsage(attempt); recordAiUsage(attempt);
        recordAiUsage({ model, status: 'failure' });
        recordAiUsage({ ...attempt, usageFinal: false, responseId: 'two' });
        recordAiUsage({ ...attempt, responseModel: 'unpriced', responseId: 'three' });
        recordAiUsage({ ...attempt, outcomeUnknown: true, responseId: 'four' });
        recordAiUsage({ model, requestStarted: false });
        return { status: 'ok' };
    });
    expect(result.aiUsage).toMatchObject({ requests: 5, estimatedUsd: null, knownEstimatedUsd: .00084, unknownCostRequests: 4, unknownUsageRequests: 3 });
    expect(onUsage).toHaveBeenLastCalledWith(result.aiUsage, 'run1');
    expect(hasUsageRun()).toBe(false);
    expect(summarizeEstimates([{ model }])).toMatchObject({ estimatedUsd: null, unknownCostRequests: 1 });
});
