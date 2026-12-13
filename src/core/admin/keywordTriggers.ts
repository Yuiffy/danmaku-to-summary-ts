import { formatSubtitleTime } from './subtitles';

export interface KeywordTrigger {
  start: number;
  end: number;
  text: string;
  keywords: string[];
  forms: string[];
  kind: 'literal' | 'ambiguous_asr' | 'meme_reference';
  verdict?: string;
  reason?: string;
}

const strings = (value: unknown): string[] => Array.isArray(value)
  ? [...new Set(value.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim()))] : [];

export function keywordSubtitleKey(start: number, end: number, text: string): string {
  return `${Math.round(start * 1000)}:${Math.round(end * 1000)}:${text.replace(/\s+/gu, ' ').trim()}`;
}

/** Project saved keyword anchors for review, including candidates from before preflight. */
export function keywordTriggers(metadata: Record<string, any>, window?: { start: number; end: number }): KeywordTrigger[] | undefined {
  const matches = metadata.window?.matchSegments, hits = metadata.aiReview?.keyword?.hits;
  if (metadata.publicationKind !== 'keyword_topic' && !Array.isArray(matches) && !Array.isArray(hits)) return undefined;
  const cues = new Map<string, KeywordTrigger>();
  for (const rows of [matches, hits]) {
    if (!window || !Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || !Number.isFinite(row.start) || !Number.isFinite(row.end) || row.end <= row.start
        || row.start < 0 || row.end <= window.start || row.start >= window.end || typeof row.text !== 'string' || !row.text.trim()) continue;
      const key = keywordSubtitleKey(row.start, row.end, row.text);
      const previous = cues.get(key);
      const keywords = strings([...(previous?.keywords || []), ...strings(row.keywords ?? row.matchedKeywords)]);
      if (!keywords.length) continue;
      const kind = row.recall?.kind;
      const hypotheses = row.recall?.hypotheses;
      const forms = strings(Array.isArray(hypotheses) ? hypotheses.map(hypothesis => hypothesis?.form) : []);
      cues.set(key, { start: row.start, end: row.end, text: row.text, keywords, forms: forms.length ? forms : previous?.forms || [],
        kind: kind === 'ambiguous_asr' || kind === 'meme_reference' ? kind : previous?.kind || 'literal',
        verdict: typeof row.verdict === 'string' ? row.verdict : previous?.verdict,
        reason: typeof row.reason === 'string' ? row.reason.trim() : previous?.reason });
    }
  }
  return [...cues.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

export function keywordTriggerLabel(trigger: KeywordTrigger): string {
  const keyword = trigger.keywords.join('、');
  const match = trigger.kind === 'meme_reference' ? '关联梗召回' : trigger.kind === 'ambiguous_asr' ? '疑似读音召回' : '字幕命中';
  const review = ['mention', 'confirmed'].includes(trigger.verdict || '') ? ' · 已确认关联'
    : ['false_match', 'rejected'].includes(trigger.verdict || '') ? ' · 复核为误命中' : ' · 关联待核';
  return `${keyword} · ${match}${review}`;
}

export function keywordTriggerSummary(triggers: KeywordTrigger[]): string {
  const first = triggers.find(trigger => ['mention', 'confirmed'].includes(trigger.verdict || '')) || triggers[0];
  return first ? `${keywordTriggerLabel(first)} · ${formatSubtitleTime(first.start).split(',')[0]}「${first.text}」`
    : '关键词切片缺少可定位的命中记录';
}
