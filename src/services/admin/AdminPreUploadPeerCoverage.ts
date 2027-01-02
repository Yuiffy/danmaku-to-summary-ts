import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { AdminClipStore } from './AdminClipStore';
import { AdminError, atomicJson, digest, readJson } from './AdminFiles';
import { subtitleRows } from '../../core/admin/subtitles';
import { peerSupportSummary, reviewablePeerIds } from '../../core/admin/peerSupportSummary';
import { CoverageCandidate, CoverageDecision, CoverageSettings, coverageSettings, PeerVideo } from '../../workflows/clipping/peerCoverage';
import { createPeerApi, PeerApi } from '../../workflows/clipping/peerCoverageApi';
import { RECENT_COVERAGE_MS, runPeerCuration } from '../../workflows/clipping/peerCoverageRuntime';
import { coverageHostQuery, CoverageStreamerRegistry } from '../../workflows/clipping/peerCoverageSearch';

export type PreUploadPeerCoverageStatus = 'disabled' | 'original' | 'covered' | 'needs_review';
export type PeerCheckpoint = 'precision' | 'upload';
export interface PreUploadPeerCoverageResult {
  checkpoint?: PeerCheckpoint;
  status: PreUploadPeerCoverageStatus;
  reason: string;
  cached: boolean;
  decision?: CoverageDecision;
  evidencePath?: string;
  evidenceSha256?: string;
  checkedAt?: string;
  searchIndexCheckedAt?: string;
}

export interface PreUploadPeerCoverageGate {
  check(id: string, detail: any, output: (text: string) => void,
    update: (value: { phase: string }) => void, checkpoint?: PeerCheckpoint): Promise<PreUploadPeerCoverageResult>;
}

/** Both Web paths must check the actual edited source before starting precision.
 * Only the existing direct-publication permission covers an outage at enqueue. */
export async function requirePeerClearance(input: {
  clips: AdminClipStore; gate?: PreUploadPeerCoverageGate; id: string; checkpoint: PeerCheckpoint;
  validate(): void; update(value: { phase: string }): void; output(text: string): void;
  note: string; override: boolean; directFeedback?: boolean;
}): Promise<void> {
  const { id, clips, checkpoint, gate, output, update } = input;
  if (!gate) return;
  input.validate();
  const detail = clips.detail(id);
  if (detail.category !== 'clip') return;
  const action = checkpoint === 'precision' ? '精切' : '投稿';
  const peer = await gate.check(id, detail, output, update, checkpoint);
  input.validate();
  if (peer.status === 'disabled' || peer.status === 'original') return;
  const unavailable = peer.decision?.failureKind === 'platform_unavailable';
  if (peer.status === 'needs_review' && unavailable && input.directFeedback && checkpoint === 'upload') {
    output(`\n投稿前 B 站同题核查调用失败，按本次反馈投稿授权继续入队。${peer.reason}\n`);
    return;
  }
  if (peer.status === 'covered') output(`\n${peerSupportSummary(peer.decision?.support)}\n`);
  if (input.override && !unavailable) {
    const bvids = reviewablePeerIds(peer.decision);
    const previous = detail.evidence?.preUploadPeerCoverage;
    // A new match discovered on refresh is not covered by a previous checkbox.
    const seen = new Set(reviewablePeerIds(previous?.decision));
    if (!bvids.length || bvids.some(bvid => !seen.has(bvid))) {
      throw new AdminError(`同题证据已变化，请核对当前命中视频后再确认${action}`);
    }
    clips.recordPeerCoverageOverride(id, { status: peer.status, reason: peer.reason, note: input.note, bvids, checkpoint });
    output(`\n人工已复核同题${peer.status === 'covered' ? '结果' : '待核证据'}，按二次授权继续${action}。${peer.reason}\n`);
    return;
  }
  update({ phase: `${action}前同题核查未通过（已暂停${action}）` });
  const reason = peer.status === 'covered' ? '已确认 B 站存在同题成片'
    : unavailable ? 'B 站同题核查没有可用证据，不能人工放行' : 'B 站同题核查未完成';
  throw new AdminError(`${reason}，已暂停${action}。${peer.reason}`);
}

interface CacheEntry {
  key: string;
  id: string;
  checkedAt: string;
  indexFetchedAt?: number;
  expiresAt: number;
  sourceSrtSha256: string;
  sourceWindow: { start: number; end: number };
  evidencePath?: string;
  evidenceSha256?: string;
  decision: CoverageDecision;
}
interface GateState {
  version: 1;
  entries: Record<string, CacheEntry>;
  searchIndex?: { query: string; fetchedAt: number; results: any[] };
  peerDetails?: Record<string, { fetchedAt: number; video: any }>;
  rate: { lastSearchAt?: number; queries: Record<string, number>; daily: Record<string, number> };
}

const CACHE_VERSION = 1;
const COVERED_TTL_MS = 24 * 60 * 60 * 1000;
// An "original" result is only reusable while it is backed by a fresh shared
// index. Keep its own TTL short as a second guard when an old state file is
// restored or the index schema changes.
const ORIGINAL_TTL_MS = 20 * 60 * 1000;
const REVIEW_TTL_MS = 30 * 60 * 1000;
// One broad page refresh is shared by every clip. The 15-minute cadence keeps
// the account from spending its daily budget in a burst, while bounding the
// window in which a just-posted video can be absent from an original result.
const QUERY_COOLDOWN_MS = 15 * 60 * 1000;
const GLOBAL_SEARCH_COOLDOWN_MS = 3 * 60 * 1000;
const DAILY_SEARCH_BUDGET = 96;
const MAX_SEARCHES_PER_CHECK = 1;
const RECENT_INDEX_TTL_MS = RECENT_COVERAGE_MS;
const RECENT_INDEX_RETENTION_MS = 24 * 60 * 60 * 1000;
const PEER_DETAIL_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_INDEX_RESULTS = 40;

function previousLeads(candidate: CoverageCandidate, sourceSha: string, originals: any[]): PeerVideo[] {
  const leads = new Map<string, PeerVideo>();
  for (const original of originals) {
    if (original?.sourceMediaPath !== candidate.source || original.sourceSrtSha256 !== sourceSha
        || original.sourceWindow?.start !== candidate.start || original.sourceWindow?.end !== candidate.end) continue;
    const decision = original.decision || original;
    const ids = new Set(reviewablePeerIds(decision));
    for (const hit of [decision.peer, ...(Array.isArray(decision.matches) ? decision.matches : [])]) {
      if (!ids.has(hit?.bvid) || !/^[1-9]\d*$/u.test(hit.aid) || !/^[1-9]\d*$/u.test(hit.ownerId)) continue;
      leads.set(hit.bvid, { bvid: hit.bvid, aid: String(hit.aid), ownerId: String(hit.ownerId),
        title: String(hit.title || '').slice(0, 200), description: '', publishedAt: Number(hit.publishedAt) || 0,
        complete: false, duration: 0, cues: [] });
      if (leads.size === 5) return [...leads.values()];
    }
  }
  return [...leads.values()];
}

const dayKey = (at: number) => new Date(at).toISOString().slice(0, 10);
const clone = <T>(value: T): T => structuredClone(value);
const publishedAtMs = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
};
const mergeRecentResults = (previous: any[] | undefined, incoming: any[], now: number): any[] => {
  const byBvid = new Map<string, any>();
  for (const row of [...(previous || []), ...incoming]) {
    if (!row || typeof row.bvid !== 'string' || !/^BV[a-zA-Z0-9]{10}$/u.test(row.bvid)) continue;
    const old = byBvid.get(row.bvid);
    byBvid.set(row.bvid, old ? { ...old, ...row } : row);
  }
  return [...byBvid.values()]
    .filter(row => {
      const published = publishedAtMs(row.publishedAt);
      return !published || now - published <= RECENT_INDEX_RETENTION_MS;
    })
    .sort((a, b) => publishedAtMs(b.publishedAt) - publishedAtMs(a.publishedAt))
    .slice(0, MAX_INDEX_RESULTS);
};

export class AdminPreUploadPeerCoverage implements PreUploadPeerCoverageGate {
  private readonly cachePath: string;
  private readonly evidenceDir: string;
  private readonly supportPath: string;
  private readonly now: () => number;
  private readonly apiFactory: (cookie: string) => PeerApi;
  constructor(private readonly root: string, private readonly clips: AdminClipStore,
    private readonly loadConfig: () => Promise<any> | any,
    private readonly request: (prompt: string) => Promise<string>, options: {
      now?: () => number;
      apiFactory?: (cookie: string) => PeerApi;
      cachePath?: string;
      evidenceDir?: string;
      supportPath?: string;
    } = {}) {
    this.now = options.now || Date.now;
    this.apiFactory = options.apiFactory || ((cookie: string) => createPeerApi(cookie));
    this.cachePath = options.cachePath || path.join(root, 'data/runtime/clip_peer_coverage_cache.json');
    this.evidenceDir = options.evidenceDir || path.join(root, 'data/runtime/peer_coverage/pre-upload');
    this.supportPath = options.supportPath || path.join(root, 'data/runtime/clip_peer_support.json');
  }

  private state(): GateState {
    let saved: any = null;
    try { saved = readJson(this.cachePath, null); } catch { saved = null; }
    if (!saved || saved.version !== CACHE_VERSION || !saved.entries || !saved.rate) {
      return { version: CACHE_VERSION, entries: {}, rate: { queries: {}, daily: {} } };
    }
    return { version: CACHE_VERSION, entries: saved.entries, searchIndex: saved.searchIndex, peerDetails: saved.peerDetails || {}, rate: {
      lastSearchAt: saved.rate.lastSearchAt,
      queries: saved.rate.queries || {}, daily: saved.rate.daily || {}
    } };
  }
  private saveState(state: GateState): void {
    const cutoff = this.now() - 2 * 24 * 60 * 60 * 1000;
    for (const [key, value] of Object.entries(state.entries)) if (value.expiresAt < cutoff) delete state.entries[key];
    for (const [query, at] of Object.entries(state.rate.queries)) if (at < cutoff) delete state.rate.queries[query];
    for (const [day, count] of Object.entries(state.rate.daily)) if (count <= 0 || day < dayKey(cutoff)) delete state.rate.daily[day];
    const detailCutoff = this.now() - PEER_DETAIL_TTL_MS;
    for (const [bvid, detail] of Object.entries(state.peerDetails || {})) if (detail.fetchedAt < detailCutoff) delete state.peerDetails![bvid];
    atomicJson(this.cachePath, state);
  }

  /** The recording window of a verified montage includes deleted topics. */
  private editorialOutput(id: string, record: any, metadata: any) {
    const bound = metadata.manualRevisionSource;
    if (metadata.mode !== 'local_review' || bound?.kind !== 'verified_editorial') return undefined;
    const output = metadata.output || {}, end = output.duration;
    if (bound.version !== 1 || record.pendingCut || record.pendingRebuild || metadata.rebuildRequired
        || output.mediaError || output.burnedSubtitles !== true || !Number.isFinite(end) || end <= 0
        || !Number.isSafeInteger(output.srtSegmentCount) || output.srtSegmentCount <= 0
        || !Number.isFinite(metadata.window?.duration) || Math.abs(metadata.window.duration - end) > .002) {
      throw new AdminError('精切成片待制作或未绑定完整字幕，请重新核验');
    }
    const mediaPath = this.clips.checkedInput(output.mediaPath, ['.mp4', '.mkv', '.webm']);
    const srtPath = this.clips.checkedInput(output.srtPath, ['.srt']);
    if (this.clips.asset(id, 'media') !== mediaPath || this.clips.asset(id, 'subtitles') !== srtPath
        || fs.statSync(srtPath).size > 32 * 1024 * 1024) throw new AdminError('精切成片或字幕路径已变更');
    const bytes = fs.readFileSync(srtPath);
    if (createHash('sha256').update(bytes).digest('hex') !== bound.subtitles) {
      throw new AdminError('精切烧录字幕已变更，请重新核验');
    }
    return { start: 0, end, srtPath, mediaPath, bytes, count: output.srtSegmentCount };
  }

  private async candidate(id: string, detail: any) {
    const record = this.clips.record(id), metadata = this.clips.metadata(record);
    const editorial = this.editorialOutput(id, record, metadata);
    const composed = editorial || this.clips.collabOutput(record, metadata);
    const window = composed ? { start: composed.start, end: composed.end } : this.clips.sourceWindow(record, metadata);
    if (!window) throw new AdminError('同题核查缺少有效源窗口，已暂停本次操作');
    const srtPath = composed?.srtPath || this.clips.checkedInput(metadata.source?.srtPath || record.sourceSrtPath, ['.srt']);
    const source = composed?.mediaPath || this.clips.checkedInput(metadata.source?.mediaPath || record.sourceMediaPath,
      ['.flv', '.mp4', '.mkv', '.ts', '.webm']);
    if (fs.statSync(srtPath).size > 32 * 1024 * 1024) throw new AdminError('源字幕超出读取限制');
    const bytes = editorial?.bytes || fs.readFileSync(srtPath);
    const text = bytes.toString('utf8').replace(/^\uFEFF/u, '');
    const rows = subtitleRows(text).filter(row => row.at >= window.start - .001 && row.end <= window.end + .001);
    if (editorial && rows.length !== editorial.count) throw new AdminError('精切字幕条数或时间与成片不符');
    const cues = rows.map((row, index) => ({ id: `S${index + 1}`, start: row.at, end: row.end, text: row.text }));
    const roomId = String(record.roomId || metadata.roomId || '').trim()
      || /^录制-([1-9]\d*)-\d{8}-\d{6}-\d+-/u.exec(path.basename(source))?.[1];
    if (!roomId) throw new AdminError('同题核查无法确定源录播房间号，已暂停本次操作');
    const candidate: CoverageCandidate = { id: String(id), roomId,
      host: String(record.streamerName || metadata.streamerName || ''), source, start: window.start, end: window.end,
      title: String(detail.title || record.title || ''), cues };
    const sourceSrtSha256 = createHash('sha256').update(bytes).digest('hex');
    const previous = previousLeads(candidate, sourceSrtSha256, [metadata.curation, this.clips.preUploadPeerCoverage(id)]);
    const policyVersion = 'pre-upload-peer-v5';
    const key = digest(JSON.stringify({ policyVersion, id, source, sourceSrtSha256,
      sourceWindow: window, roomId: candidate.roomId, host: candidate.host,
      title: candidate.title, description: String(detail.description || '').slice(0, 1000),
      coverText: String(detail.coverText || '').slice(0, 300) }));
    return { candidate, sourceSrtSha256, key, previous };
  }

  private result(entry: CacheEntry, cached: boolean, searchIndexCheckedAt?: number): PreUploadPeerCoverageResult {
    const decision = clone(entry.decision);
    const status: PreUploadPeerCoverageStatus = decision.status === 'covered' ? 'covered'
      : decision.status === 'original' ? 'original' : 'needs_review';
    return { status, reason: decision.reason, cached, decision, evidencePath: entry.evidencePath,
      evidenceSha256: entry.evidenceSha256, checkedAt: entry.checkedAt,
      ...(searchIndexCheckedAt ? { searchIndexCheckedAt: new Date(searchIndexCheckedAt).toISOString() } : {}) };
  }

  /** A cache hit or an unavailable login has no new comparison file. Record the
   * checkpoint separately without copying either transcript or changing the proof. */
  private receipt(candidate: CoverageCandidate, result: PreUploadPeerCoverageResult): void {
    const { id, host, title, start, end } = candidate;
    const { checkpoint, cached, searchIndexCheckedAt, evidenceSha256, status, reason, decision } = result;
    atomicJson(path.join(this.evidenceDir, `${id}-receipt-${randomUUID()}.json`), {
      version: 1, scope: 'peer_check_receipt', checkedAt: new Date(this.now()).toISOString(),
      checkpoint, cached, searchIndexCheckedAt, evidenceSha256, candidates: [{ id, host, title, start, end }],
      decisions: [{ candidateId: id, status, reason, support: decision?.support, matches: decision?.matches,
        searches: decision?.searches?.map(({ query, bvids, previousBvids }) => ({ query, bvids, previousBvids })) }]
    });
  }

  private broadQuery(candidate: CoverageCandidate, raw: CoverageSettings, registry?: CoverageStreamerRegistry): string {
    const configured = raw.preUploadSearchQuery;
    if (typeof configured === 'string' && configured.trim().length >= 2) return configured.trim().slice(0, 80);
    return coverageHostQuery(candidate, registry);
  }

  async check(id: string, detail: any, output: (text: string) => void,
    update: (value: { phase: string }) => void, checkpoint: PeerCheckpoint = 'upload'): Promise<PreUploadPeerCoverageResult> {
    const label = checkpoint === 'precision' ? '精切前' : '投稿前';
    const config = await this.loadConfig();
    const raw = config?.clipCuration as CoverageSettings | undefined;
    if (!raw?.enabled) return { status: 'disabled', reason: `${label}同题核查未启用`, cached: false, checkpoint };
    const { candidate, sourceSrtSha256, key, previous } = await this.candidate(id, detail);
    const policy = coverageSettings(raw);
    const cookie = String(config?.bilibili?.cookie || '');
    const query = this.broadQuery(candidate, raw, config?.ai?.streamerRegistry);
    const state = this.state(), current = this.now(), hit = state.entries[key];
    const indexFresh = state.searchIndex?.query === query && current - state.searchIndex.fetchedAt < RECENT_INDEX_TTL_MS;
    if (hit?.id === id && hit.expiresAt > current && indexFresh && hit.indexFetchedAt === state.searchIndex?.fetchedAt
        && previous.every(old => hit.decision.matches?.some(row => row.bvid === old.bvid && row.aid === old.aid && row.ownerId === old.ownerId))
        && hit.evidencePath && hit.evidenceSha256 && fs.existsSync(hit.evidencePath)
        && digest(fs.readFileSync(hit.evidencePath, 'utf8')) === hit.evidenceSha256) {
      const cached = { ...this.result(hit, true, state.searchIndex!.fetchedAt), checkpoint };
      this.receipt(candidate, cached);
      this.clips.savePreUploadPeerCoverage(id, { ...cached, cacheKey: key, sourceSrtSha256, sourceMediaPath: candidate.source,
        sourceWindow: { start: candidate.start, end: candidate.end }, expiresAt: hit.expiresAt });
      output(`\n${label}同题核查命中缓存（${cached.status}）\n`);
      return cached;
    }

    if (!cookie.trim()) {
      const decision: CoverageDecision = { candidateId: candidate.id, inputDigest: digest(JSON.stringify(candidate)),
        status: 'needs_review', failureKind: 'platform_unavailable', reason: 'B站登录态不可用，不能认定没有同题切片' };
      return this.persistDecision(key, id, candidate, sourceSrtSha256, decision, checkpoint);
    }
    update({ phase: `正在进行${label} B 站同题核查` });
    output(`\n${label} B 站同题核查（有缓存和限频保护）\n`);
    const evidencePath = path.join(this.evidenceDir, `${id}-${key.slice(0, 16)}-${randomUUID()}.json`);
    const baseApi = this.apiFactory(cookie);
    let searches = 0, indexFetchedAt: number | undefined;
    const limitedApi: PeerApi = { ...baseApi,
      read: async video => {
        const cachedState = this.state(), cached = cachedState.peerDetails?.[video.bvid], at = this.now();
        if (cached && cached.video.duration > 0 && cached.video.aid === video.aid && cached.video.ownerId === video.ownerId
            && at - cached.fetchedAt < PEER_DETAIL_TTL_MS) return clone(cached.video) as any;
        const detail = await baseApi.read(video);
        if (!detail) return detail;
        const latest = this.state();
        latest.peerDetails = { ...(latest.peerDetails || {}), [video.bvid]: { fetchedAt: this.now(), video: clone(detail) } };
        this.saveState(latest);
        return detail;
      },
      search: async (searchQuery, limit) => {
      const cachedState = this.state(), cachedAt = this.now();
      if (cachedState.searchIndex?.query === query && cachedAt - cachedState.searchIndex.fetchedAt < RECENT_INDEX_TTL_MS) {
        indexFetchedAt = cachedState.searchIndex.fetchedAt;
        return clone(cachedState.searchIndex.results) as any;
      }
      const latest = this.state(), at = this.now(), today = dayKey(at);
      if (searches >= MAX_SEARCHES_PER_CHECK) throw new Error('同题核查本次只刷新一个近期结果索引，请稍后重试');
      if (!searches && latest.rate.lastSearchAt && at - latest.rate.lastSearchAt < GLOBAL_SEARCH_COOLDOWN_MS) {
        throw new Error('B站查询冷却中，请稍后重试');
      }
      if (latest.rate.queries[searchQuery] && at - latest.rate.queries[searchQuery] < QUERY_COOLDOWN_MS) {
        throw new Error('相同搜索词仍在冷却中，请稍后重试');
      }
      if ((latest.rate.daily[today] || 0) >= DAILY_SEARCH_BUDGET) throw new Error('今日 B 站搜索预算已用尽，请明日或人工重试');
      latest.rate.lastSearchAt = at;
      latest.rate.queries[searchQuery] = at;
      latest.rate.daily[today] = (latest.rate.daily[today] || 0) + 1;
      searches++;
      this.saveState(latest);
      const results = await baseApi.search(searchQuery, Math.max(20, limit), { order: 'pubdate', page: 1 });
      indexFetchedAt = at;
      const refreshed = this.state();
      refreshed.searchIndex = { query, fetchedAt: at,
        results: mergeRecentResults(refreshed.searchIndex?.query === query ? refreshed.searchIndex.results : [], results, at) };
      this.saveState(refreshed);
      return clone(refreshed.searchIndex.results) as any;
    } };
    const decisions = await runPeerCuration({ candidates: [candidate], checkpoint, settings: { ...policy, maxSearchQueries: Math.min(policy.maxSearchQueries, MAX_SEARCHES_PER_CHECK) },
      streamerRegistry: config?.ai?.streamerRegistry, previousPeers: () => previous,
      cookie, evidencePath, statePath: this.supportPath, support: true, skipEditorialAssessment: true,
      searchQueries: () => [query], searchPlan: () => [{ query, limit: 20, order: 'pubdate', page: 1 }], rerankPeers: true },
      async (phase, prompt) => { update({ phase: `${label}同题核查 · ${phase}` }); return this.request(prompt); }, limitedApi);
    const decision = decisions[0] || { candidateId: candidate.id, inputDigest: digest(JSON.stringify(candidate)),
      status: 'needs_review', reason: 'B站同题核查没有返回有效结果' } as CoverageDecision;
    const evidenceSha256 = fs.existsSync(evidencePath) ? digest(fs.readFileSync(evidencePath, 'utf8')) : undefined;
    return this.persistDecision(key, id, candidate, sourceSrtSha256, decision, checkpoint, indexFetchedAt, evidencePath, evidenceSha256);
  }

  private async persistDecision(key: string, id: string, candidate: CoverageCandidate, sourceSrtSha256: string,
    decision: CoverageDecision, checkpoint: PeerCheckpoint, indexFetchedAt?: number,
    evidencePath?: string, evidenceSha256?: string): Promise<PreUploadPeerCoverageResult> {
    const checkedAt = new Date(this.now()).toISOString();
    const ttl = decision.status === 'covered' ? COVERED_TTL_MS : decision.status === 'original' ? ORIGINAL_TTL_MS : REVIEW_TTL_MS;
    const entry: CacheEntry = { key, id, checkedAt, indexFetchedAt, expiresAt: this.now() + ttl, sourceSrtSha256,
      sourceWindow: { start: candidate.start, end: candidate.end }, evidencePath, evidenceSha256, decision: clone(decision) };
    const state = this.state(); state.entries[key] = entry; this.saveState(state);
    const result = { ...this.result(entry, false, indexFetchedAt), checkpoint };
    if (!evidencePath) this.receipt(candidate, result);
    this.clips.savePreUploadPeerCoverage(id, { ...result, cacheKey: key, sourceSrtSha256, sourceMediaPath: candidate.source,
      sourceWindow: entry.sourceWindow, expiresAt: entry.expiresAt });
    return result;
  }
}
