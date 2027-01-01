import { readFileSync } from 'node:fs';
import type fetch from 'node-fetch';

type Secret = { apiKey?: string; enabled?: boolean; textApiKey?: string };
type Keys = { providers?: Record<string, Secret>; qqbot?: Secret; tuZi?: Secret };

function authorizedKey(file: string, authorization: string): string | undefined {
  try {
    const keys: Keys = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const primary = keys.providers?.['yuiffy-openai-api-provider'];
    const known = [keys.providers?.daiYu?.apiKey, keys.qqbot?.apiKey, keys.tuZi?.apiKey, keys.tuZi?.textApiKey];
    if (primary?.enabled === true && known.some(key => key && authorization === 'Bearer ' + key)) return primary.apiKey;
  } catch { /* Standalone callers can operate without project secrets. */ }
  return undefined;
}

export function officialBody(body: string, endpoint: string): string | undefined {
  const payload = JSON.parse(body);
  if (!/^gpt-/i.test(payload?.model)) return;
  if (!endpoint.includes('/images/')) {
    // QQ drops tool definitions on its final turn. Chat Completions rejects orphaned tool options.
    if (endpoint === '/v1/chat/completions' && !payload.tools?.length && payload.tool_choice === 'none') {
      delete payload.tool_choice;
      delete payload.parallel_tool_calls;
    }
    if (payload.max_tokens != null) {
      payload.max_completion_tokens ??= payload.max_tokens;
      delete payload.max_tokens;
    }
    delete payload.thinking;
    delete payload.prompt_cache_options;
    if (/^gpt-[56]/i.test(payload.model)) delete payload.temperature;
    for (const message of payload.messages || payload.input || []) {
      if (Array.isArray(message?.content)) {
        for (const block of message.content) delete block.prompt_cache_breakpoint;
      }
    }
  }
  return JSON.stringify(payload);
}

// Keep the legacy transport, headers and multipart stream untouched for fallback.
export function preferOpenAI(transport: typeof fetch, file: string, imageModel?: string,
  send: (url: string, init: fetch.RequestInit, fallback?: boolean) => Promise<fetch.Response> = (url, init) => transport(url, init)) {
  return async (url: string, init: fetch.RequestInit) => {
    let attempted = false;
    const endpoint = /\/v1\/(chat\/completions|responses|images\/(?:edits|generations))$/.exec(url)?.[0];
    const headers = init.headers as Record<string, string>;
    const key = endpoint && authorizedKey(file, headers?.Authorization || headers?.authorization);
    if (key && !init.signal?.aborted) {
      const multipart = endpoint === '/v1/images/edits' && /^gpt-image-/i.test(imageModel || '');
      const body = multipart ? (init.body as unknown as { getBuffer(): Buffer }).getBuffer()
        : typeof init.body === 'string' ? officialBody(init.body, endpoint) : undefined;
      if (body) {
        try {
          attempted = true;
          const response = await send('https://api.openai.com' + endpoint, {
            method: 'POST', redirect: 'error', body, signal: init.signal, size: init.size, timeout: init.timeout,
            headers: { Authorization: 'Bearer ' + key, 'Content-Type': multipart ? headers['content-type'] : 'application/json' }
          });
          if (response.ok) return response;
          response.body?.resume?.();
        } catch (error) {
          if (init.signal?.aborted) throw error;
        }
      }
    }
    return send(url, init, attempted);
  };
}
