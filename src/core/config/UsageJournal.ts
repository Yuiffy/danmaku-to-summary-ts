import { mkdirSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type fetch from 'node-fetch';

type Row = Record<string, any>;
const official = 'yuiffy-openai-api-provider';
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0 ? Number(n) : null;
const safe = (s: string) => /^[a-z0-9._-]{1,90}$/i.test(s) && !/^sk-/i.test(s) ? s : 'unknown';

export function scriptFlow(stack = new Error().stack || '') {
  for (const [pattern, flow] of [
    [/participant_visual/, 'speaker-vision'], [/enhancement_runner/, 'clip-enhancement'],
    [/legacy_keyword_verifier/, 'clip-verification'], [/selection_request|topic_clipper/, 'clip-selection'],
    [/own_stream_clipper/, 'own-clips'], [/live_content_summary/, 'live-summary'],
    [/full_reply_workflow/, 'replies'], [/enhanced_auto_summary/, 'summary'],
    [/clipping[\\/]/, 'clips']
  ] as const) if (pattern.test(stack)) return flow;
  return 'text';
}

export function journal(file: string, flow: string, provider: string, model: string, status: number,
  data?: Row, fallback = false, now = Date.now()) {
  if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || process.env.JEST_WORKER_ID) return;
  try {
    const usage = data?.usage || data?.usageMetadata || {};
    const input = usage.input_tokens_details || usage.prompt_tokens_details || {};
    const output = usage.output_tokens_details || usage.completion_tokens_details || {};
    const writes = input.cache_write_tokens_details || {};
    const event = { at: now, flow: safe(flow), provider: safe(provider), model: safe(model || 'unknown'),
      responseModel: data?.model ? safe(data.model) : undefined, status, fallback,
      promptTokens: count(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount),
      completionTokens: count(usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount),
      cachedTokens: count(input.cached_tokens ?? usage.cachedContentTokenCount ?? usage.prompt_cache_hit_tokens),
      reasoningTokens: count(output.reasoning_tokens ?? usage.thoughtsTokenCount),
      cacheWriteTokens: count(input.cache_write_tokens), cacheWrite12hTokens: count(writes.ttl_12h_tokens),
      totalTokens: count(usage.total_tokens ?? usage.totalTokenCount) };
    const day = new Date(now + 28800000).toISOString().slice(0, 10);
    const dir = join(dirname(dirname(file)), 'data/runtime/ai-usage', day);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'node-' + process.pid + '.jsonl'), JSON.stringify(event) + '\n');
  } catch { console.warn('[ai-usage] accounting record unavailable'); }
}

function channel(url: string) {
  const host = new URL(url).hostname;
  if (host === 'api.openai.com') return official;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return 'sub2api';
  if (host === 'api.tu-zi.com') return 'tuZi';
  if (host === 'generativelanguage.googleapis.com') return 'gemini';
  if (host.endsWith('bigmodel.cn') || host === 'api.z.ai') return 'zai';
  if (host === 'api.deepseek.com') return 'deepSeek';
  return 'other';
}

// Observe the caller's own JSON decode. Cloning a large node-fetch image stream can deadlock.
export function metered(transport: typeof fetch, file: string, flow?: string | (() => string), imageModel?: string) {
  return async (url: string, init: fetch.RequestInit, fallback = false) => {
    let model = imageModel, provider = 'unknown';
    try {
      provider = channel(url);
      model ||= (typeof init.body === 'string' && JSON.parse(init.body).model)
        || /\/models\/([\w.-]+):generateContent/.exec(url)?.[1];
    } catch { /* An unrecognized payload must not block the call. */ }
    const label = (typeof flow === 'function' ? flow() : flow) || scriptFlow();
    const save = (status: number, data?: Row) => journal(file, label, provider, model || 'unknown', status, data, fallback);
    let response: fetch.Response;
    try { response = await transport(url, init); }
    catch (error) { save(0); throw error; }
    if (!response.ok || typeof response.json !== 'function') save(response.status || 0);
    else {
      const decode = response.json.bind(response);
      let saved = false;
      response.json = async () => {
        let data;
        try { data = await decode(); return data; }
        finally { if (!saved) save(response.status || 200, data); saved = true; }
      };
    }
    return response;
  };
}
