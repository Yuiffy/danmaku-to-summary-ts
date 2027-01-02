import { modelTransport } from '../../../core/config/ModelTransport';
import { MODEL_CALL_TIMEOUT_MS } from './QueryTiming';
import { investigationModel } from './RecordingStats';
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { ConfigObject, loadConfigLayers } from '../../../core/config/ConfigLayers';
import { AgentComplete, AgentMessage, QUESTION_TOOLS, runQuestionAgent } from './QuestionAgent';
import { debutStatsTool } from './QuestionTools';
import { LiveQuestionConfig, NO_EVIDENCE, QuestionAnswerer, validateQuestionConfig } from './QuestionPolicy';
import { QuestionCorpus } from './QuestionCorpus';
import { createRemoteEmbedder } from './EmbeddingClient';
import { createLocalEmbedder } from './LocalEmbedding';
import { getProjectRoot } from '../../../core/config/ProjectPaths';
import { createPublicSearchFactory, PublicSearchFactory } from './PublicSearchRuntime';

interface DaiyuSettings { apiKey: string; url: string; model: string; proxy?: string }
function object(value: unknown): ConfigObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ConfigObject : {};
}

export function questionProviderModel(config: unknown): string {
  const root = object(config), ai = object(root.ai), text = object(object(ai.text).daiYu), provider = object(object(ai.providers).daiYu);
  const model = text.model || provider.model || 'gpt-6-luna';
  return typeof model === 'string' && model.trim() ? model.trim() : 'gpt-6-luna';
}

export function questionProviderSettings(config: ConfigObject): DaiyuSettings {
  const ai = object(config.ai);
  const text = object(object(ai.text).daiYu);
  const provider = object(object(ai.providers).daiYu);
  const key = text.apiKey || provider.apiKey;
  const base = text.baseUrl || provider.baseURL || provider.baseUrl || 'http://localhost:8080';
  const model = questionProviderModel(config);
  const proxy = text.proxy ?? provider.proxy;
  if (text.enabled === false || provider.enabled === false || typeof key !== 'string' || !key.trim() ||
      typeof base !== 'string' || typeof model !== 'string' || !model.trim() || model.length > 120 ||
      /[\p{Cc}\p{Cf}]/u.test(model) || proxy !== undefined && typeof proxy !== 'string') {
    throw new Error('Configure daiYu question provider credentials in the explicit provider config');
  }
  let url: URL;
  try { url = new URL(base); } catch { throw new Error('Invalid daiYu question provider endpoint'); }
  if (url.username || url.password || url.search || url.hash ||
      url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('daiYu questions require HTTPS or a loopback HTTP endpoint');
  }
  url.pathname = url.pathname.replace(/\/$/u, '').replace(/\/v1$/u, '') + '/v1/chat/completions';
  return { apiKey: key, url: url.toString(), model: model.trim(), proxy: proxy as string | undefined };
}

/** Fixed provider endpoint; configured model, endpoint and credentials are never placed in model context. */
export function createDaiyuQuestionCompletion(settings: DaiyuSettings, transport = fetch): AgentComplete {
  const agent = settings.proxy ? new HttpsProxyAgent(settings.proxy) : undefined;
  return async (request, signal) => {
    if (signal.aborted) throw new Error('Question cancelled');
    try {
      const response = await modelTransport(transport, 'live-qa')(settings.url, {
        method: 'POST', redirect: 'error', signal: signal as any, timeout: MODEL_CALL_TIMEOUT_MS, size: 128 * 1024, agent,
        headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: settings.model, messages: request.messages,
          tools: request.debutDate ? [debutStatsTool(request.debutDate)] : QUESTION_TOOLS,
          ...(request.phase === 'review' ? { response_format: { type: 'json_object' } } : {}),
          tool_choice: request.toolChoice, parallel_tool_calls: false, max_tokens: 2048
        })
      });
      if (!response.ok) throw new Error('Provider request failed');
      const data = await response.json() as { choices?: Array<{ message?: AgentMessage }> };
      const message = data?.choices?.[0]?.message;
      const toolOnly = message?.content === undefined && Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
      if (!message || !toolOnly && message.content !== null && typeof message.content !== 'string' ||
          message.content && message.content.length > 12000 ||
          message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw new Error('Invalid provider response');
      // Rebuild the assistant turn; provider-supplied roles and unrelated fields cannot enter the conversation.
      return { content: message.content ?? null, tool_calls: message.tool_calls };
    } catch { throw new Error('daiYu question request failed'); }
  };
}

export function createLiveQuestionAnswerer(config?: LiveQuestionConfig, botUid?: string): QuestionAnswerer | undefined {
  if (!config) return undefined;
  validateQuestionConfig(config);
  if (!config.enabled) return undefined;
  let settings: DaiyuSettings;
  let publicSearch: PublicSearchFactory;
  try {
    const providerConfig = loadConfigLayers({ configPath: config.providerConfigPath });
    settings = questionProviderSettings(providerConfig);
    publicSearch = createPublicSearchFactory(config.providerConfigPath, settings.proxy);
  }
  catch { throw new Error('Unable to load daiYu question provider configuration'); }

  return async (request, signal, progress) => {
    const model = investigationModel(request.question, settings.model);
    const complete = createDaiyuQuestionCompletion({ ...settings, model });
    const started = Date.now();
    let modelMs = 0, toolMs = 0, modelTurns = 0;
    let status = 'answered';
    const semantic = config.semantic?.enabled ? config.semantic : undefined;
    const evidence = new QuestionCorpus(config, request, signal, botUid, semantic ? () => semantic.backend === 'local' ?
      createLocalEmbedder(semantic, getProjectRoot()) : createRemoteEmbedder(semantic, settings) : undefined, undefined, progress);
    try {
      const result = await runQuestionAgent(request, signal, evidence, complete, step => {
        if (step.phase === 'model') { modelMs += step.elapsedMs; modelTurns++; }
        else toolMs += step.elapsedMs;
        console.info('[question step]', JSON.stringify({ roomId: request.roomId, askedAt: request.askedAt, ...step }));
      }, publicSearch(signal));
      status = result.answer === NO_EVIDENCE ? 'no-evidence' : 'answered';
      return result;
    } catch (error) {
      status = signal.aborted ? 'cancelled' : 'failed';
      throw error;
    } finally {
      await evidence.close();
      try {
        console.info('[question query]', JSON.stringify({ model, roomId: request.roomId, askedAt: request.askedAt,
          searchedRooms: evidence.rooms.map(room => room.roomId), status, elapsedMs: Math.max(0, Date.now() - started), modelMs, toolMs, modelTurns }));
      } catch { /* Diagnostics must not turn an answer into a failed query. */ }
    }
  };
}
