import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { collectEvidence, learnPlans } from '../itinerary/runtime';
import { publicSpeakerIdentity } from '../clipping/speakerIdentity';
import { prompt, responseFormat, selectRows, validate } from './policy';
import { commit, defaultFile, reserve } from './store';

const hash = (content: string) => createHash('sha256').update(content).digest('hex');

// A conflicting verified speaker or explicitly mixed speech overrides model attribution.
function speakerFilter(srt: string, digest: string, count: number, names: string[]) {
  const sidecar = path.join(path.dirname(srt), path.parse(srt).name + '.asr_evidence.json');
  if (!fs.existsSync(sidecar)) return () => true;
  const data = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  if (data.version !== 1 || data.subtitleSha256 !== digest || !Array.isArray(data.segments) ||
      data.segments.length !== count) return () => true;
  return (row: { id: string }) => {
    const speaker = data.segments[Number(row.id.slice(1)) - 1]?.speaker;
    const verified = publicSpeakerIdentity(speaker);
    return speaker?.status !== 'mixed' && (!verified || names.includes(verified));
  };
}

export async function learnSession(options: Parameters<typeof collectEvidence>[0], generate: Parameters<typeof learnPlans>[1]) {
  const { config, session, root, srtPath } = options;
  const cfg = config.ai?.streamerMemory, registry = config.ai?.streamerRegistry || {};
  const room = String(session.roomId);
  const host = Object.keys(registry).find(id => registry[id].roomIds?.map(String).includes(room));
  if (!cfg?.enabled || !srtPath || !host || !cfg.streamerIds?.includes(host)) return { status: 'disabled' };
  const file = path.resolve(root, cfg.file || defaultFile);
  const srt = fs.realpathSync(srtPath);
  const { rows, inputs } = await collectEvidence({ root, config, session: { ...session, title: undefined }, srtPath: srt });
  const digest = inputs[srt];
  const profile = registry[host];
  const eligible = speakerFilter(srt, digest, rows.length, [host, profile.displayName, ...(profile.speakerLabels || []),
    ...(profile.aliases || [])]);
  // Review SRT prefixes can be unverified voice candidates. Never give these names to the model.
  const review = /\.speaker\.srt$/iu.test(srt);
  const selected = selectRows(rows.filter(eligible).map(row => review
    ? { ...row, text: row.text.replace(/^\[[^\]]+\]\s*/u, '') } : row));
  const model = cfg.model || 'gpt-6-luna';
  const source = hash(JSON.stringify([room, srt.replace(/\.speaker\.srt$/iu, '.srt')]));
  const request = prompt(selected, registry[host].displayName || host, session.title || '');
  const key = hash(JSON.stringify([1, source, srt, digest, session.startedAt, model, request, responseFormat]));
  const coverage = { scanned: rows.length, selected: selected.length, partial: selected.length < rows.length };
  if (!reserve(file, key, source)) return { status: 'cached', ...coverage };
  let usage: unknown;
  try {
    const result = selected.length ? await generate(request, {
      primaryModel: model, maxTokens: 4800, thinkingBudgetTokens: 512, reasoningEffort: 'low', timeoutMs: 120000,
      wordLimit: 3600, responseFormat, strictEvaluation: true, fallbackModelsEnabled: false, transientMaxAttempts: 1
    }) : { text: '{"events":[]}', meta: null };
    usage = result.meta;
    const raw = JSON.parse(result.text.trim().replace(/^\x60{3}(?:json)?\s*/u, '').replace(/\s*\x60{3}$/u, ''));
    const events = validate(raw, selected);
    if (hash(fs.readFileSync(srt, 'utf8')) !== digest) throw new Error('Subtitle changed');
    commit(file, key, 'success', usage, { room, srt, digest, events });
    return { status: 'success', accepted: events.length, discarded: raw.events.length - events.length, ...coverage };
  } catch {
    commit(file, key, 'failed', usage);
    return { status: 'failed', ...coverage };
  }
}
