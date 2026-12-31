import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { normalizeOpenAIReasoningEffort, validateImageInputs } from '../text/requests';
import { RetryPolicy, resolveRetryPolicy, retryReason, retryDelay } from '../text/retry';
import { mediaUsage } from '../ai/usage';
import { estimateRequest } from '../ai/usagePricing';

export interface StagePrice {
    confirmed: boolean; version: string; inputCnyPerMillion: number;
    cachedInputCnyPerMillion: number; outputCnyPerMillion: number;
}
export interface StageConfig {
    provider: 'daiYu' | 'tuZi'; model: string; apiMode: 'responses' | 'chatCompletions';
    reasoningEffort: string; maxTokens: number; maxInputTokens: number; timeoutMs: number;
    capabilities: { reasoningEfforts: string[]; images: boolean; imageTokenUpperBound?: number };
    price?: StagePrice;
    retry?: RetryPolicy;
}
export interface BudgetConfig {
    mode?: 'enforce' | 'log_only';
    ledgerPath: string; globalCny?: number; roomCny?: number; sessionCny?: number;
    holdoutReserveCny?: number;
}
export interface StageContext { stage: string; roomId: string; sessionId: string; split?: 'screening' | 'holdout';
    outputContract?: { key: string; type: string; allowDomainRejected?: boolean } | null; responseDiagnosticsDirectory?: string }
export interface Generation {
    text: string; meta?: { usage?: unknown; attempts?: Array<Record<string, any>>; [key: string]: any };
}
export type Generate = (provider: StageConfig['provider'], prompt: string, options: Record<string, unknown>) => Promise<Generation>;
interface LedgerRow extends StageContext {
    id: string; attempt: number; startedAt: string; reservedCny: number | null; chargedCny: number | null;
    accountingMode?: 'enforce' | 'log_only';
    status: 'reserved' | 'success' | 'failure'; request: Record<string, unknown>;
    price: StagePrice | null; elapsedMs?: number; rawUsage?: unknown; costCny?: number | null;
    usageUnknown?: boolean; response?: Record<string, unknown>; error?: string;
    reconciliationRequired?: boolean;
}
interface Ledger { version: 1; rows: LedgerRow[] }
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const roundUp = (value: number) => Math.ceil(value * 1e8) / 1e8;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function validateStageRequest(config: StageConfig, prompt: string, images: string[] = []): void {
    if (!config || !['daiYu', 'tuZi'].includes(config.provider) || !config.model?.trim()
        || !['responses', 'chatCompletions'].includes(config.apiMode)) throw new Error('Explicit provider, model and protocol required');
    if (typeof config.reasoningEffort !== 'string' || !config.reasoningEffort.trim()) throw new Error('Explicit reasoning effort required');
    const effort = normalizeOpenAIReasoningEffort(config.reasoningEffort);
    if (!config.capabilities?.reasoningEfforts?.includes(effort)) throw new Error(`Unverified reasoning capability: ${config.model}/${effort}`);
    for (const key of ['maxTokens', 'maxInputTokens', 'timeoutMs'] as const) {
        if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(`Invalid stage ${key}`);
    }
    validateImageInputs(images);
    if (images.length && (!config.capabilities.images || !finite(config.capabilities.imageTokenUpperBound)
        || config.capabilities.imageTokenUpperBound <= 0)) throw new Error('Image capability/token bound is not verified');
    // UTF-8 bytes deliberately overestimate text tokens; image encoding bytes are not token counts.
    const inputBound = Buffer.byteLength(prompt, 'utf8') + 512 + images.length * (config.capabilities.imageTokenUpperBound || 0);
    if (inputBound > config.maxInputTokens) throw new Error('Stage input exceeds reserved token bound');
}

export function validateStage(config: StageConfig, prompt: string, images: string[] = [], live = true): number {
    validateStageRequest(config, prompt, images);
    if (!config.price?.version || (live && config.price.confirmed !== true)
        || ![config.price.inputCnyPerMillion, config.price.cachedInputCnyPerMillion, config.price.outputCnyPerMillion].every(finite)) {
        throw new Error('Confirmed channel pricing required before paid requests');
    }
    return roundUp((config.maxInputTokens * Math.max(config.price.inputCnyPerMillion, config.price.cachedInputCnyPerMillion)
        + config.maxTokens * config.price.outputCnyPerMillion) / 1e6);
}

async function updateLedger<T>(config: BudgetConfig, update: (ledger: Ledger) => T): Promise<T> {
    if (!path.isAbsolute(config.ledgerPath)) throw new Error('Budget ledgerPath must be absolute and shared across workers');
    fs.mkdirSync(path.dirname(config.ledgerPath), { recursive: true });
    const lock = `${config.ledgerPath}.lock`;
    const deadline = Date.now() + 10000;
    let fd: number;
    while (true) {
        try { fd = fs.openSync(lock, 'wx'); break; } catch (error: any) {
            if (error.code !== 'EEXIST' || Date.now() >= deadline) throw new Error(`Budget ledger unavailable: ${error.message}`);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    }
    const temporary = `${config.ledgerPath}.${randomUUID()}.tmp`;
    try {
        const ledger: Ledger = fs.existsSync(config.ledgerPath)
            ? JSON.parse(fs.readFileSync(config.ledgerPath, 'utf8')) : { version: 1, rows: [] };
        if (ledger.version !== 1 || !Array.isArray(ledger.rows)
            || ledger.rows.some(row => (!finite(row.chargedCny) && !(row.accountingMode === 'log_only' && row.chargedCny === null))
                || (!finite(row.reservedCny) && !(row.accountingMode === 'log_only' && row.reservedCny === null)))) throw new Error('Invalid budget ledger');
        const result = update(ledger);
        // Each reservation and settlement rewrites the shared ledger while the
        // cross-worker lock is held. Avoid formatting every historical row twice.
        fs.writeFileSync(temporary, JSON.stringify(ledger) + '\n', 'utf8');
        fs.renameSync(temporary, config.ledgerPath);
        return result;
    } finally {
        fs.closeSync(fd);
        fs.unlinkSync(lock);
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
}

export function calculateCost(usage: any, price: StageConfig['price']): number | null {
    if (!price || price.confirmed !== true || !price.version
        || ![price.inputCnyPerMillion, price.cachedInputCnyPerMillion, price.outputCnyPerMillion].every(finite)) return null;
    const input = usage?.input_tokens ?? usage?.prompt_tokens;
    const output = usage?.output_tokens ?? usage?.completion_tokens;
    const cached = usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0;
    if (![input, output, cached].every(finite) || cached > input) return null;
    // Reasoning tokens are already part of output_tokens/completion_tokens.
    return roundUp(((input - cached) * price.inputCnyPerMillion + cached * price.cachedInputCnyPerMillion
        + output * price.outputCnyPerMillion) / 1e6);
}

export async function runStage(config: StageConfig, budget: BudgetConfig, context: StageContext,
    prompt: string, images: string[], generate: Generate): Promise<Generation> {
    const policy = resolveRetryPolicy(config.retry);
    const deadlineAt = Date.now() + config.timeoutMs;
    const retryLedgerIds: string[] = [], retryAttempts: Array<Record<string, any>> = [];
    for (let attempt = 1; ; attempt++) {
        if (Date.now() >= deadlineAt) throw new Error('Text generation deadline exceeded');
        try {
            const result = await runStageAttempt(config, budget, context, prompt, images, generate, deadlineAt);
            return { ...result, meta: { ...result.meta, retryLedgerIds,
                ...(retryAttempts.length ? { retryAttempts, retryUsageUnknown: retryAttempts.some(row => row.usageUnknown !== false) } : {}) } };
        } catch (error: any) {
            const last = error.attempts?.at(-1);
            const reason = retryReason(last ? { status: last.httpStatus, code: last.code, message: last.error,
                outcomeUnknown: last.outcomeUnknown } : error, policy);
            if (!error.ledgerId || !reason || attempt >= policy.maxAttempts) {
                error.retryLedgerIds = retryLedgerIds;
                if (retryAttempts.length) error.attempts = [...retryAttempts, ...(error.attempts || [])];
                throw error;
            }
            const delay = retryDelay(policy, attempt, last?.retryAfter || null);
            if (delay > policy.maxDelayMs || Date.now() + delay >= deadlineAt) throw error;
            retryLedgerIds.push(error.ledgerId);
            retryAttempts.push(...(error.attempts || []));
            console.warn(`[TEXT_RETRY] ${JSON.stringify({ stage: context.stage, provider: config.provider,
                model: config.model, nextAttempt: attempt + 1, waitMs: delay, reason, ledgerId: error.ledgerId })}`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
}

async function runStageAttempt(config: StageConfig, budget: BudgetConfig, context: StageContext,
    prompt: string, images: string[], generate: Generate, deadlineAt: number): Promise<Generation> {
    if (!budget || (budget.mode !== undefined && !['enforce', 'log_only'].includes(budget.mode))) throw new Error('Invalid stage accounting mode');
    const logOnly = budget.mode === 'log_only';
    validateStageRequest(config, prompt, images);
    const reservation = logOnly ? null : validateStage(config, prompt, images);
    config = { ...config, reasoningEffort: normalizeOpenAIReasoningEffort(config.reasoningEffort) };
    if ((!logOnly && (![budget.globalCny, budget.roomCny, budget.sessionCny, budget.holdoutReserveCny ?? 0].every(finite)
        || (budget.holdoutReserveCny || 0) > budget.globalCny!))
        || !context.roomId || !context.sessionId || !context.stage) throw new Error('Explicit finite budgets and scope required');
    const request = { provider: config.provider, model: config.model, apiMode: config.apiMode,
        reasoningEffort: config.reasoningEffort, maxTokens: config.maxTokens, maxInputTokens: config.maxInputTokens,
        timeoutMs: config.timeoutMs, promptChars: prompt.length, imageCount: images.length,
        promptSha256: sha(prompt), imageSha256: images.map(sha) };
    const row = await updateLedger(budget, ledger => {
        if (!logOnly) {
            if (ledger.rows.some(item => item.reconciliationRequired || item.chargedCny === null)) throw new Error('Budget reconciliation required before more paid requests');
            const sum = (predicate: (item: LedgerRow) => boolean) => ledger.rows.filter(predicate).reduce((n, item) => n + item.chargedCny!, 0);
            const allowed = [
                [sum(() => true), budget.globalCny!],
                [sum(item => item.roomId === context.roomId), budget.roomCny!],
                [sum(item => item.roomId === context.roomId && item.sessionId === context.sessionId), budget.sessionCny!],
                ...(context.split === 'holdout' ? [] : [[sum(item => item.split !== 'holdout'), budget.globalCny! - (budget.holdoutReserveCny || 0)]])
            ];
            if (allowed.some(([used, limit]) => used + reservation! > limit + 1e-9)) throw new Error('Concurrent stage budget exhausted');
        }
        const entry: LedgerRow = { ...context, id: randomUUID(),
            attempt: ledger.rows.filter(item => item.roomId === context.roomId && item.sessionId === context.sessionId && item.stage === context.stage).length + 1,
            startedAt: new Date().toISOString(), reservedCny: reservation, chargedCny: reservation,
            status: 'reserved', accountingMode: logOnly ? 'log_only' : 'enforce', request, price: config.price || null };
        ledger.rows.push(entry);
        return entry;
    });
    const started = Date.now();
    let result: Generation | undefined;
    let failure: any;
    try {
        result = await generate(config.provider, prompt, { primaryModel: config.model, reasoningEffort: config.reasoningEffort,
            apiMode: config.apiMode, maxTokens: config.maxTokens, timeoutMs: config.timeoutMs,
            deadlineAt, images, strictEvaluation: true,
            structuredOutputKey: context.outputContract?.key, structuredOutputType: context.outputContract?.type,
            structuredOutputAllowDomainRejected: context.outputContract?.allowDomainRejected === true,
            responseDiagnosticsDirectory: context.responseDiagnosticsDirectory, requestPhase: context.stage,
            exactModel: true, fallbackModelsEnabled: false, allowProviderFallback: false, strictResponses: true,
            transientMaxAttempts: 1, promptCacheRolloutPercent: 0 });
        if (!result?.text?.trim()) throw new Error('Empty stage output');
        const attempts = result.meta?.attempts || [];
        if (attempts.length !== 1 || attempts[0].provider !== config.provider || attempts[0].model !== config.model
            || attempts[0].apiModeUsed !== config.apiMode || attempts[0].reasoningEffortSent !== config.reasoningEffort) {
            throw new Error('Strict stage request parameters could not be verified');
        }
        if (attempts[0].responseModel && attempts[0].responseModel !== config.model) throw new Error('Strict stage returned a different model');
        if (attempts[0].reasoningEffortReturned && attempts[0].reasoningEffortReturned !== config.reasoningEffort) throw new Error('Strict stage returned a different reasoning effort');
    } catch (error) { failure = error; }
    const attempts = failure?.attempts || result?.meta?.attempts || [];
    const last = attempts.at(-1) || {};
    const usage = result?.meta?.usage || last.rawUsage || last.usage || null;
    const reconciliationRequired = attempts.length > 1 || Boolean(last.responseModel && last.responseModel !== config.model)
        || String(failure?.message || '').startsWith('Strict stage');
    const cost = reconciliationRequired || last.usageFinal === false || last.outcomeUnknown === true ? null : calculateCost(usage, config.price);
    const usageUnknown = !finite(usage?.input_tokens ?? usage?.prompt_tokens)
        || !finite(usage?.output_tokens ?? usage?.completion_tokens) || last.usageFinal === false || last.outcomeUnknown === true;
    const estimate = estimateRequest({ ...mediaUsage(usage || {}), model: config.model,
        usageUnknown: usageUnknown || reconciliationRequired });
    await updateLedger(budget, ledger => {
        const current = ledger.rows.find(item => item.id === row.id);
        if (!current || current.status !== 'reserved') throw new Error('Missing budget reservation');
        Object.assign(current, { status: failure ? 'failure' : 'success', elapsedMs: Date.now() - started,
            rawUsage: usage, costCny: cost, chargedCny: cost ?? reservation, usageUnknown, ...estimate,
            costUnknown: cost === null,
            costUnknownReason: cost !== null ? null : reconciliationRequired ? 'unverified_routing'
                : usageUnknown ? 'unknown_or_nonfinal_usage' : 'unconfirmed_price',
            reconciliationRequired,
            response: { model: last.responseModel || null, reasoningEffort: last.reasoningEffortReturned || null,
                capabilityVerified: Boolean(last.responseModel && last.reasoningEffortReturned),
                requestId: last.requestId || null, responseId: last.responseId || null, attempts },
            ...(failure ? { error: String(failure.message || failure) } : {}) });
    });
    if (!logOnly && cost !== null && cost > reservation!) throw new Error('Provider exceeded reserved usage; ledger reconciled, stop this run');
    if (failure) {
        failure.ledgerId = row.id;
        throw failure;
    }
    return { ...result!, meta: { ...result!.meta, ledgerId: row.id, accountingMode: row.accountingMode,
        costCny: cost, costUnknown: cost === null, usageUnknown, ...estimate, elapsedMs: Date.now() - started,
        usage } };
}
