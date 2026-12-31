/** Public OpenAI Standard reference prices per million tokens, 2026-12-30.
 * https://developers.openai.com/api/docs/pricing
 * Keep separate from channel-specific CNY reservations and settled charges. */
export const PRICE_BASIS = 'openai-standard-usd-2026-12-30';
const prices = new Map<string, [number, number, number]>([
    ['gpt-6.3-astra', [8, .40, 40]], ['gpt-6.2-astra', [8, .40, 40]],
    ['gpt-6.2-sol', [2, .10, 10]], ['gpt-6.1-sol', [2, .10, 10]],
    ['gpt-6-sol', [2, .20, 10]], ['gpt-6-luna', [.10, .01, .50]]
]);
type Row = Record<string, any>;
const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const round = (value: number) => Math.round(value * 1e9) / 1e9;

export function estimateRequest(row: Row) {
    const unknown = (reason: string) => ({ estimatedUsd: null, estimateUnavailable: reason });
    if (row.requestStarted === false || row.usageFinal === false || row.usageUnknown || row.outcomeUnknown) return unknown('usage');
    const rate = prices.get(row.responseModel || row.model);
    if (!rate) return unknown('model');
    const { promptTokens: input, completionTokens: output } = row;
    const cached = row.cachedTokens ?? 0;
    const writes = row.cacheWriteTokens ?? 0;
    const longWrites = row.cacheWrite12hTokens ?? 0;
    const shortWrites = row.cacheWrite30mTokens ?? writes - longWrites;
    if (![input, output, cached, writes, longWrites, shortWrites].every(valid) || cached + writes > input
        || shortWrites + longWrites !== writes) return unknown('usage');
    const long = input > 272000;
    const [normal, hit, completion] = rate;
    const amount = ((input - cached - writes + shortWrites * 1.25 + longWrites * 2.5) * normal + cached * hit) * (long ? 2 : 1)
        + output * completion * (long ? 1.5 : 1);
    return { estimatedUsd: round(amount / 1e6), priceBasis: PRICE_BASIS,
        ...(row.cachedTokens == null || row.cacheWriteTokens == null || writes && row.cacheWrite12hTokens == null
            ? { cachePricingAssumed: true } : {}) };
}

/** Never turn missing provider receipts into a zero bill or reprice old runs. */
export function summarizeEstimates(requests: Row[]) {
    const amounts = requests.filter(row => typeof row.estimatedUsd === 'number' && Number.isFinite(row.estimatedUsd) && row.estimatedUsd >= 0);
    const unknownCostRequests = requests.length - amounts.length;
    const knownEstimatedUsd = round(amounts.reduce((sum, row) => sum + row.estimatedUsd, 0));
    return { estimatedUsd: unknownCostRequests ? null : knownEstimatedUsd, knownEstimatedUsd, unknownCostRequests,
        estimatedRequests: amounts.length, assumedCacheRequests: amounts.filter(row => row.cachePricingAssumed).length };
}

export function costLabel(summary: ReturnType<typeof summarizeEstimates>) {
    const amount = summary.knownEstimatedUsd.toFixed(6);
    if (!summary.unknownCostRequests) return '预估 $' + amount;
    return (summary.estimatedRequests ? '已知约 $' + amount + '，' : '') + summary.unknownCostRequests + ' 次费用未知';
}
