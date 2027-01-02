import { parseMetrics, summarizeMetrics } from './RecordingMetrics';
import { QueryProgress, recordingProgress, RECORDING_READ_TIMEOUT_MS } from './QueryTiming';
import { parseStats } from './RecordingStats';
import { dayMs, localDate, readMedia } from './RecordingMedia';
import { loadMediaIndex } from './RecordingMediaIndex';
import { readCounts } from './RecordingMetricIndex';
import { debutQuestion, readDebutEvidence } from './DebutAudience';
import { Embedder } from './EmbeddingClient';
import { readGiftCatalog } from './GiftCatalog';
import { LiveQuestionConfig, QuestionClue, QuestionRequest } from './QuestionPolicy';
import { embeddingQuestion, isGiftQuestion, QuestionRoom, questionScope } from './QuestionScope';
import { EvidenceHit, EvidenceSearchHit, QuestionEvidence, RecordingEvidence, StoredEvidence, parseRecordingSearch } from './RecordingEvidence';
import { loadManifest, searchSubtitleIndex, SemanticMatch, SemanticFocus } from './SubtitleIndex';
import { SubtitleLexicalReader } from './SubtitleLexicalIndex';
import { recordingSessionKey } from './SubtitleCorpus';
import { createFtsSearch } from './RecordingFtsIndex';
import { BrowseResult, OpeningResult, parseListRecordings, parseReadRecordings } from './RecordingBrowser';
import { parseReadOpenings } from './RecordingOpenings';
import { parseRecordingCalendar, RecordingCalendar } from './RecordingCalendar';
import { streamerKnowledge } from './StreamerKnowledge';
import type { ReactionWindow } from './SpeechReactions';
import { readLiveOverview } from './LiveOverview';
import { defaultFile, recall } from '../../../workflows/memory/store';

interface RoomCorpus { room: QuestionRoom; recordings: RecordingEvidence; gifts?: Promise<EvidenceSearchHit[]> }
interface Origin { corpus: RoomCorpus; localId: string; gift?: EvidenceSearchHit }

/** One bounded question, sequential room searches, cached query embeddings, room-qualified evidence IDs. */
export class QuestionCorpus implements QuestionEvidence {
  readonly scopeDescription: string;
  readonly debut?: QuestionEvidence['debut'];
  readonly rooms: QuestionRoom[];
  readonly coverage = new Map<string, { indexedFiles: number; indexComplete: boolean; catalogStatus: 'disabled' | 'ready' | 'unavailable'; lexicalStatus: 'disabled' | 'ready' | 'partial' }>();
  embeddingStatus: 'disabled' | 'ready' | 'unavailable';
  private readonly withProgress: ReturnType<typeof recordingProgress>;
  private readonly corpora: RoomCorpus[];
  private readonly origins = new Map<string, Origin>();
  private readonly overviewClues = new Map<string, QuestionClue>();
  private overviewCalls = 0;
  private readonly recordingOrigins = new Map<string, { corpus: RoomCorpus; localId: string }>();
  private readonly semanticCache = new Map<string, Promise<SemanticMatch[]>>();
  private embedder?: Embedder;
  private readonly vectors = new Map<string, Promise<Float32Array | undefined>>();
  private readonly lexicalReader = new SubtitleLexicalReader();

  constructor(private readonly config: LiveQuestionConfig, private readonly request: Pick<QuestionRequest, 'roomId' | 'question' | 'askedAt'>,
    private readonly signal: AbortSignal, private readonly botUid?: string, private readonly makeEmbedder?: () => Embedder, maxRooms = 3,
    progress?: QueryProgress) {
    this.withProgress = recordingProgress(signal, progress);
    this.rooms = questionScope(config, request.roomId, request.question, maxRooms);
    const askedAt = request.askedAt ?? Date.now();
    const debut = debutQuestion(request.question, askedAt);
    if (debut && this.rooms.length === 1 && this.rooms[0].roomId === request.roomId) {
      this.debut = { date: debut.date, read: async () => {
        const proof = await this.withProgress('弹幕统计', undefined, () =>
          readDebutEvidence(config, request.roomId, askedAt, debut, (roomId, roots, input) =>
            new RecordingEvidence(roots, signal, { roomId, botUid }).scanAudience(input), signal), [debut.date, debut.date]);
        this.overviewClues.set(proof.evidenceId, { kind: 'recording-metrics', roomId: request.roomId,
          roomName: this.rooms[0].name, date: proof.date, time: '', excerpt: proof.excerpt });
        return proof;
      } };
    }
    this.scopeDescription = `本次查询资料范围：${JSON.stringify(this.rooms.map(({ roomId, name }) => ({ roomId, name })))}。回答与引用必须分清来源。`
      + streamerKnowledge(this.rooms.map(room => room.roomId), request.question);
    this.embeddingStatus = config.semantic?.enabled ? 'unavailable' : 'disabled';
    this.corpora = this.rooms.map(room => {
      this.coverage.set(room.roomId, { indexedFiles: 0, indexComplete: false, catalogStatus: config.giftCatalogs?.[room.roomId] ? 'unavailable' : 'disabled', lexicalStatus: config.lexical?.enabled || config.semantic?.enabled ? 'partial' : 'disabled' });
      const fts = config.lexical?.enabled ? createFtsSearch(config.lexical, room.roomId, config.recordingRoots[room.roomId], signal, botUid) : undefined;
      return { room, recordings: new RecordingEvidence(config.recordingRoots[room.roomId], signal, { botUid, question: request.question, roomId: room.roomId, askedAt: request.askedAt,
        ...(fts ? { ftsSearch: async (date, terms, focus) => {
          const result = await fts(date, terms, focus);
          Object.assign(this.coverage.get(room.roomId)!, { indexedFiles: result.indexedFiles, indexComplete: result.complete,
            lexicalStatus: result.available && result.complete ? 'ready' : 'partial' });
          return result;
        } } : {}),
        ...(config.semantic?.enabled ? { indexedSearch: (date, terms, focus) => this.lexical(room.roomId, date, terms, focus) } : {}),
        ...(config.semantic?.enabled && makeEmbedder ? { semanticSearch: (date, _terms, focus) => this.semantic(room.roomId, date, focus) } : {}) }) };
    });
  }

  private async lexical(roomId: string, date: string | null, terms: string[], focus?: SemanticFocus): Promise<SemanticMatch[]> {
    const config = this.config.semantic!, roots = this.config.recordingRoots[roomId];
    const manifest = await loadManifest(config, roomId, roots);
    if (!this.config.lexical?.enabled) Object.assign(this.coverage.get(roomId)!, { indexedFiles: manifest?.sources.length || 0, indexComplete: !!manifest && !manifest.incomplete });
    if (!manifest) return [];
    let question = this.request.question.normalize('NFKC').toLowerCase();
    for (const alias of this.rooms.flatMap(room => room.aliases).sort((a, b) => b.length - a.length)) {
      question = question.split(alias.normalize('NFKC').toLowerCase()).join(' ');
    }
    const result = await this.lexicalReader.search(config.directory, manifest.sources, terms,
      question, this.signal, date, focus?.session ? new Set(manifest.sources.filter(source =>
        recordingSessionKey(source) === recordingSessionKey(focus.session!)).map(source => source.file)) : focus?.files);
    if (!this.config.lexical?.enabled) this.coverage.get(roomId)!.lexicalStatus = result.complete && !manifest.incomplete ? 'ready' : 'partial';
    return result.matches;
  }

  private async semantic(roomId: string, date: string | null, focus?: SemanticFocus): Promise<SemanticMatch[]> {
    const query = embeddingQuestion(focus?.query || this.request.question);
    const key = JSON.stringify([roomId, date, query, focus?.files ? [...focus.files].sort() : null, focus?.session ? recordingSessionKey(focus.session) : null]);
    let operation = this.semanticCache.get(key);
    if (!operation) {
      operation = (async () => {
        const config = this.config.semantic!, roots = this.config.recordingRoots[roomId];
        const manifest = await loadManifest(config, roomId, roots);
        if (!this.config.lexical?.enabled) Object.assign(this.coverage.get(roomId)!, { indexedFiles: manifest?.sources.length || 0, indexComplete: !!manifest && !manifest.incomplete });
        if (!manifest?.sources.length) return [];
        if (!this.vectors.has(query) && this.vectors.size < 6) this.vectors.set(query, (async () => {
          try {
            this.embedder ??= this.makeEmbedder!();
            const [vector] = await this.embedder.embed([query], this.signal, true);
            this.embeddingStatus = 'ready'; return vector;
          } catch { this.signal.throwIfAborted(); return undefined; }
        })());
        const vector = await this.vectors.get(query);
        const files = focus?.session ? new Set(manifest.sources.filter(source =>
          recordingSessionKey(source) === recordingSessionKey(focus.session!)).map(source => source.file)) : focus?.files;
        return vector ? searchSubtitleIndex(config, roomId, roots, vector, date, this.signal, files) : [];
      })();
      this.semanticCache.set(key, operation);
    }
    return operation;
  }

  private qualify(corpus: RoomCorpus, hit: EvidenceHit, gift?: EvidenceSearchHit): EvidenceHit {
    const evidenceId = `r${corpus.room.roomId}_${hit.evidenceId}`;
    this.origins.set(evidenceId, { corpus, localId: hit.evidenceId, gift });
    return { ...hit, evidenceId, roomId: corpus.room.roomId, roomName: corpus.room.name };
  }
  private qualifyBrowse(corpus: RoomCorpus, result: BrowseResult): BrowseResult {
    return { ...result, recordings: result.recordings.map(entry => {
      const recordingId = `r${corpus.room.roomId}_${entry.recordingId}`;
      this.recordingOrigins.set(recordingId, { corpus, localId: entry.recordingId });
      return { ...entry, recordingId, sessionId: `r${corpus.room.roomId}_${entry.sessionId}`,
        roomId: corpus.room.roomId, roomName: corpus.room.name,
        preview: entry.preview.map(hit => ({ ...hit, ...this.qualify(corpus, hit), context: this.qualifyContext(corpus, hit.context) })) };
    }) };
  }
  async speechReactions(window: ReactionWindow) {
    const [corpus] = this.corpora;
    if (this.corpora.length !== 1) return;
    const summary = await this.withProgress('弹幕反应', window.days >= 7 ? 20 : undefined,
      () => corpus.recordings.speechReactions(window), [window.fromDate, window.toDate]);
    if (!summary) return;
    return { ...summary, examples: summary.examples.map(({ chat, subtitle }) => ({
      chat: this.qualify(corpus, chat), subtitle: subtitle && this.qualify(corpus, subtitle)
    })) };
  }
  async metrics(args: unknown) {
    const input = parseMetrics(args, this.request.askedAt ?? Date.now());
    const topic = input.metrics.length > 1 ? '录播统计' : input.metrics[0] === 'media' ? '录播时长'
      : input.metrics[0] === 'subtitle' ? '字幕统计' : '弹幕统计';
    const days = input.dates.size * this.rooms.length;
    const estimate = days >= 90 || this.rooms.length > 1 || (days >= 30 && input.terms.length)
      ? (days > 730 || input.terms.length ? 30 : 20) : undefined;
    return this.withProgress(topic, estimate, () => this.collectMetrics(input), [input.fromDate, localDate(input.until - 1)]);
  }
  private async collectMetrics(input: ReturnType<typeof parseMetrics>) {
    const rooms = [];
    const deadline = Date.now() + RECORDING_READ_TIMEOUT_MS;
    const toDate = localDate(input.until - 1);
    for (const { roomId, name: roomName } of this.rooms) {
      this.signal.throwIfAborted();
      const roots = this.config.recordingRoots[roomId];
      const media = input.metrics.includes('media') ? await readMedia(roots, roomId, input.from, input.until, this.signal, {
        durations: await loadMediaIndex(this.config.lexical?.enabled ? this.config.lexical.directory : undefined, roomId, this.signal),
        timeoutMs: Math.max(0, deadline - Date.now())
      }) : undefined;
      const index = input.metrics.some(m => m !== 'media') ? await readCounts(this.config.lexical, roomId, roots,
        this.botUid, input.fromDate, toDate, input.metrics, input.terms, this.signal, deadline) : undefined;
      const result = summarizeMetrics(input, media, index);
      const evidenceId = Object.values(result.total).some(Boolean) ? 'r' + roomId + '_metrics' + this.overviewClues.size : undefined;
      let excerpt: string | undefined;
      if (evidenceId) {
        const parts = [input.fromDate + '至' + toDate + (result.hasGaps ? '（部分覆盖）' : result.throughQuestionTime ? '（截至提问时）' : '')];
        if (result.total.media) parts.push('录播去重覆盖' + result.total.media.duration);
        for (const kind of ['subtitle', 'danmaku'] as const) {
          const counts = result.total[kind];
          if (counts) parts.push((kind === 'subtitle' ? '字幕' : '弹幕') + counts.cues + '条' +
            input.terms.map((term, i) => '，“' + term + '”' + counts.occurrences[i] + '次').join(''));
        }
        excerpt = parts.join('，');
        this.overviewClues.set(evidenceId, { kind: 'recording-metrics', roomId, roomName, date: toDate, time: '', excerpt });
      }
      rooms.push({ roomId, roomName, ...(evidenceId && { kind: 'recording-metrics' as const, evidenceId, excerpt }), ...result });
    }
    return { kind: 'recording-metrics' as const, rooms, limited: rooms.some(room => room.limited),
      fromDate: input.fromDate, toDate, groupBy: input.groupBy,
      terms: input.terms, notice: '时长按录制区间并集切北京时间自然日，非平台直播时长。字幕/弹幕按索引归档日，不同录制时钟可能重复收录同一内容，occurrences对应terms顺序，字面次数不证明本人提及。null为缺资料，不得外推。' };
  }
  async stats(args: unknown) {
    const input = parseStats(args);
    const long = Date.parse(input.toDate) - Date.parse(input.fromDate) >= 6 * dayMs || this.rooms.length > 1;
    const rooms = [];
    for (const corpus of this.corpora) {
      const result = await this.withProgress(input.kind === 'subtitle' ? '字幕统计' : '弹幕统计',
        long ? 20 : undefined, () => corpus.recordings.stats(input), [input.fromDate, input.toDate]);
      rooms.push({ roomId: corpus.room.roomId, roomName: corpus.room.name, ...result,
        hits: result.hits.map(hit => this.qualify(corpus, hit)) });
    }
    return { limited: rooms.some(room => room.limited), rooms };
  }
  async calendar(args: unknown): Promise<{ calendars: Array<RecordingCalendar & { roomId: string; roomName: string }>; limited: boolean }> {
    parseRecordingCalendar(args);
    const calendars = [];
    for (const corpus of this.corpora) {
      this.signal.throwIfAborted();
      const result = await this.withProgress('直播日历', undefined, () => corpus.recordings.calendar(args));
      calendars.push({ ...result, roomId: corpus.room.roomId, roomName: corpus.room.name,
        days: result.days.map(day => ({ ...day, recordingIds: day.recordingIds.map(localId => {
          const id = `r${corpus.room.roomId}_${localId}`;
          this.recordingOrigins.set(id, { corpus, localId }); return id;
        }) })) });
    }
    return { calendars, limited: calendars.some(calendar => calendar.limited) };
  }
  async overview(args: unknown) {
    const input = args as { date: string | null };
    if (!input || Object.keys(input).join(',') !== 'date' || input.date !== null && typeof input.date !== 'string') throw new Error('Expected date');
    const overviews = [];
    const call = ++this.overviewCalls;
    for (const room of this.rooms) {
      this.signal.throwIfAborted();
      const value = await this.withProgress('历史录播', undefined, () => readLiveOverview(this.config.recordingRoots[room.roomId],
        room.roomId, input.date, this.request.askedAt ?? Date.now(), this.signal));
      let memories: ReturnType<typeof recall> = [];
      if (this.config.streamerMemoryFile !== false) {
        try {
          memories = recall(this.config.streamerMemoryFile || defaultFile, {
            room: room.roomId, roots: this.config.recordingRoots[room.roomId], date: input.date,
            at: this.request.askedAt ?? Date.now(), question: this.request.question
          });
        } catch { /* A missing or unavailable optional index must not prevent overview reads. */ }
      }
      const memory = memories.map((event, index) => {
        const evidenceId = `r${room.roomId}_memory${call}_${index + 1}`;
        const time = new Date(event.offset * 1000).toISOString().slice(11, 19);
        const clue: QuestionClue = { kind: 'live-overview', roomId: room.roomId, roomName: room.name,
          date: event.date, time, title: '直播记忆', excerpt: JSON.stringify(event) };
        this.overviewClues.set(evidenceId, clue);
        return { ...event, evidenceId, sourceKind: clue.kind, time };
      });
      overviews.push({ room: room.name, roomId: room.roomId, ...value, ...(memory.length ? { memory } : {}), artifacts: value.artifacts.map((artifact, index) => {
        const evidenceId = `r${room.roomId}_overview${call}_${index + 1}`;
        const clue: QuestionClue = { kind: 'live-overview', roomId: room.roomId, roomName: room.name,
          date: value.session?.date || null, time: value.session?.time || '', title: artifact.kind, excerpt: artifact.text };
        this.overviewClues.set(evidenceId, clue);
        return { ...clue, ...artifact, evidenceId, sourceKind: clue.kind };
      }) });
    }
    return { overviews };
  }
  async list(args: unknown): Promise<BrowseResult> {
    const input = parseListRecordings(args);
    const limit = Math.max(1, Math.floor(input.limit / this.corpora.length));
    const result: BrowseResult = { recordings: [], total: 0, nextOffset: null, limited: false };
    for (const corpus of this.corpora) {
      this.signal.throwIfAborted();
      const page = this.qualifyBrowse(corpus, await this.withProgress('历史录播', undefined, () => corpus.recordings.list({ ...input, limit })));
      result.recordings.push(...page.recordings);
      result.total += page.total; result.limited ||= page.limited;
      if (page.nextOffset !== null) result.nextOffset = input.offset + limit;
    }
    return result;
  }
  async read(args: unknown): Promise<BrowseResult> {
    const input = parseReadRecordings(args);
    const groups = new Map<RoomCorpus, string[]>();
    for (const id of input.recordingIds) {
      const origin = this.recordingOrigins.get(id) || this.origins.get(id);
      if (!origin || 'gift' in origin && origin.gift) throw new Error('Unknown recording ID');
      const ids = groups.get(origin.corpus) || []; ids.push(origin.localId); groups.set(origin.corpus, ids);
    }
    const result: BrowseResult = { recordings: [], total: input.recordingIds.length, nextOffset: null, limited: false };
    for (const [corpus, recordingIds] of groups) {
      this.signal.throwIfAborted();
      const page = this.qualifyBrowse(corpus, await this.withProgress('历史录播', undefined, () => corpus.recordings.read({ ...input, recordingIds })));
      result.recordings.push(...page.recordings); result.limited ||= page.limited;
    }
    return result;
  }
  async openings(args: unknown): Promise<OpeningResult> {
    const input = parseReadOpenings(args), limit = Math.max(1, Math.floor(input.limit / this.corpora.length));
    const cuesPerRecording = Math.min(input.cuesPerRecording, Math.floor(384 / (limit * this.corpora.length)));
    const result: OpeningResult = { recordings: [], total: 0, nextOffset: null, limited: false, coverage: [] };
    for (const corpus of this.corpora) {
      this.signal.throwIfAborted();
      const local = await this.withProgress('开场字幕', input.limit >= 10 ? 20 : undefined,
        () => corpus.recordings.openings({ ...input, limit, cuesPerRecording }));
      const page = this.qualifyBrowse(corpus, local);
      result.recordings.push(...page.recordings); result.total += page.total; result.limited ||= page.limited;
      result.coverage.push(...local.coverage.map(coverage => ({ ...coverage, roomId: corpus.room.roomId })));
      if (page.nextOffset !== null) result.nextOffset = Math.min(result.nextOffset ?? Infinity, page.nextOffset);
    }
    return result;
  }
  async recent(args: unknown): Promise<{ hits: EvidenceSearchHit[]; limited: boolean; [key: string]: unknown }> {
    const hits: EvidenceSearchHit[] = [], coverage: unknown[] = [];
    let limited = false;
    for (const corpus of this.corpora) {
      const result = await this.withProgress('历史录播', undefined, () => corpus.recordings.recent(args));
      const { hits: roomHits, ...metadata } = result;
      coverage.push({ roomId: corpus.room.roomId, ...metadata });
      limited ||= result.limited;
      hits.push(...roomHits.map(hit => ({ ...this.qualify(corpus, hit), context: this.qualifyContext(corpus, hit.context) })));
    }
    return { hits, limited, coverage };
  }
  private qualifyContext(corpus: RoomCorpus, cues: EvidenceSearchHit['context'], gift?: EvidenceSearchHit): EvidenceSearchHit['context'] {
    return cues.map(cue => {
      if (!cue.evidenceId) return { ...cue };
      const clue = gift || corpus.recordings.clue(cue.evidenceId);
      return { ...cue, ...(clue ? { evidenceId: this.qualify(corpus, { ...clue, evidenceId: cue.evidenceId }, gift).evidenceId } : {}) };
    });
  }

  async search(args: unknown): Promise<{ hits: EvidenceSearchHit[]; limited: boolean }> {
    const input = parseRecordingSearch(args);
    this.signal.throwIfAborted();
    const anchor = input.withinEvidenceId ? this.origins.get(input.withinEvidenceId) : undefined;
    if (input.withinEvidenceId && (!anchor || anchor.gift)) throw new Error('Unknown recording session evidence ID');
    const lists: EvidenceSearchHit[][] = [];
    let limited = false;
    for (const corpus of this.corpora) {
      if (anchor && anchor.corpus !== corpus) continue;
      this.signal.throwIfAborted();
      const recordings = await this.withProgress('历史录播', !anchor && this.rooms.length > 1 ? 25 : undefined,
        () => corpus.recordings.search({ ...input, withinEvidenceId: anchor?.localId || null }));
      const gifts: EvidenceSearchHit[] = [];
      const catalog = this.config.giftCatalogs?.[corpus.room.roomId];
      if ((!input.collection || input.collection === 'recordings') && !anchor && catalog && input.kind !== 'danmaku' && isGiftQuestion(this.request.question + input.terms.join(' '))) {
        corpus.gifts ??= readGiftCatalog(catalog, this.signal).then(hits => {
          this.coverage.get(corpus.room.roomId)!.catalogStatus = 'ready'; return hits;
        }).catch(() => { this.signal.throwIfAborted(); return []; });
        let entries = (await corpus.gifts).filter(hit => !input.date || hit.catalogMonth!.startsWith(input.date.slice(0, 7)));
        // For a reverse lookup, an unrelated recent catalog can suggest a false month.
        const item = /^([\p{Script=Han}]{2,10})是哪个月的(?:舰长|提督|总督|舰礼)/u.exec(this.request.question)?.[1];
        if (item) {
          const corrections = recordings.hits.filter(hit => hit.kind === 'subtitle' && hit.excerpt.includes(item) &&
            /不是|说错|叫错/u.test(hit.excerpt)).map(hit => hit.context.map(cue => cue.text).join(' '));
          entries = entries.filter(hit => hit.excerpt.split('备注：')[0].split(/[：、。；]/u).some(label =>
            label.includes(item) || label.length >= 3 && corrections.some(text => text.includes(label))));
          if (!entries.length) limited = true;
        }
        limited ||= entries.length > 4 || this.coverage.get(corpus.room.roomId)!.catalogStatus !== 'ready';
        for (const hit of entries.slice(0, 4)) gifts.push({ ...this.qualify(corpus, hit, hit), context: this.qualifyContext(corpus, hit.context, hit) });
      }
      limited ||= recordings.limited || (!input.collection || input.collection === 'recordings') && input.kind !== 'danmaku' && !!this.config.semantic?.enabled && !this.coverage.get(corpus.room.roomId)!.indexComplete;
      lists.push([...gifts, ...recordings.hits.map(hit => ({ ...this.qualify(corpus, hit), context: this.qualifyContext(corpus, hit.context) }))]);
    }
    const hits: EvidenceSearchHit[] = [];
    // Round-robin keeps a busy room from crowding out another room in comparisons.
    for (let i = 0; i < 16 && hits.length < 16; i++) for (const list of lists) if (list[i] && hits.length < 16) hits.push(list[i]);
    return { hits, limited: limited || lists.reduce((sum, list) => sum + list.length, 0) > hits.length };
  }

  context(args: unknown): StoredEvidence | { error: string } {
    this.signal.throwIfAborted();
    const input = args as { evidenceId?: unknown };
    if (!input || Object.keys(input).length !== 1 || typeof input.evidenceId !== 'string') return { error: 'Invalid evidence ID' };
    const overview = this.overviewClues.get(input.evidenceId);
    if (overview) return { hit: { ...overview, evidenceId: input.evidenceId }, context: [] };
    const origin = this.origins.get(input.evidenceId);
    if (!origin) return { error: 'Unknown evidence ID' };
    const { corpus, gift } = origin;
    const result = gift ? { hit: gift, context: gift.context } : corpus.recordings.context({ evidenceId: origin.localId });
    return 'error' in result ? result : { hit: this.qualify(corpus, result.hit, gift), context: this.qualifyContext(corpus, result.context, gift) };
  }
  clue(id: string): QuestionClue | undefined {
    if (this.overviewClues.has(id)) return this.overviewClues.get(id);
    const origin = this.origins.get(id);
    if (!origin) return undefined;
    const { corpus, gift } = origin;
    const clue = gift || corpus.recordings.clue(origin.localId);
    if (!clue) return undefined;
    return { ...clue, roomId: corpus.room.roomId, roomName: corpus.room.name,
      ...(clue.catalogMonth ? { catalogMonth: clue.catalogMonth } : {}) };
  }
  citation(id: string): Omit<QuestionClue, 'excerpt'> | undefined {
    const clue = this.clue(id);
    if (!clue) return undefined;
    const { excerpt, ...source } = clue; void excerpt; return source;
  }
  async close(): Promise<void> { const embedder = this.embedder; this.embedder = undefined; await embedder?.close?.(); }
}
