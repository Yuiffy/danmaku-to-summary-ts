import * as ledgerFs from 'node:fs';
import * as ledgerPath from 'node:path';

const officialName = 'yuiffy-openai-api-provider';
export interface Receipt {
  day: string; flow: string; provider: string; model: string;
  calls: number; failed: number; fallback: number; input: number; output: number; cached: number;
  reasoning: number; tokens: number; missing: number; usd: number; priced: number;
}
export type AIUsageReport = ReturnType<typeof readAIUsage>;

export function readAIUsage(root: string, pricing: typeof import('../../workflows/ai/usagePricing'), now = Date.now()) {
  const groups = new Map<string, Receipt>();
  const dates: string[] = [];
  let malformed = 0;
  for (let n = 0; n < 30; n++) {
    const day = new Date(now + 28800000 - n * 86400000).toISOString().slice(0, 10);
    dates.push(day);
    const dir = ledgerPath.join(root, day);
    if (!ledgerFs.existsSync(dir)) continue;
    for (const name of ledgerFs.readdirSync(dir).filter(f => /^(node|python)-\d+\.jsonl$/.test(f))) {
      for (const line of ledgerFs.readFileSync(ledgerPath.join(dir, name), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          const { flow, provider, status } = event, model = event.responseModel || event.model;
          if (![flow, provider, model].every(v => typeof v === 'string' && /^[\w.-]{1,90}$/.test(v))
              || !Number.isInteger(status)) throw Error();
          const id = JSON.stringify([day, flow, provider, model]);
          const row = groups.get(id) || { day, flow, provider, model, calls: 0, failed: 0, fallback: 0,
            input: 0, output: 0, cached: 0, reasoning: 0, tokens: 0, missing: 0, usd: 0, priced: 0 };
          row.calls++;
          if (event.fallback) row.fallback++;
          if (status < 200 || status >= 300) row.failed++;
          const valid = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
          for (const [target, field] of Object.entries({ input: 'promptTokens', output: 'completionTokens',
            cached: 'cachedTokens', reasoning: 'reasoningTokens' })) if (valid(event[field])) row[target as "input" | "output" | "cached" | "reasoning"] += event[field];
          if (valid(event.totalTokens)) row.tokens += event.totalTokens;
          else if (valid(event.promptTokens) && valid(event.completionTokens)) row.tokens += event.promptTokens + event.completionTokens;
          else row.missing++;
          if (provider === officialName) {
            const { estimatedUsd } = pricing.estimateRequest(event);
            if (estimatedUsd != null) { row.usd += estimatedUsd; row.priced++; }
          }
          groups.set(id, row);
        } catch { malformed++; }
      }
    }
  }
  return { dates, rows: [...groups.values()], malformed, officialName, basis: pricing.PRICE_BASIS,
    generated: new Date(now).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) };
}
