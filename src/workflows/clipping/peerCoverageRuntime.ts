import { CoverageCandidate, CoverageDecision, CoverageSettings, curateCandidates, coverageSettings, PeerVideo, relevanceRerankPrompt } from './peerCoverage';
import { parseModelJson } from '../text/json';
import { createPeerApi, PeerApi, PeerPlatformUnavailable } from './peerCoverageApi';
import { supportPeer, writeCoverageJson } from './peerSupport';
import { coverageDigest } from './peerCoverage';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { buildCoverageSearchPlan, CoverageSearch, CoverageStreamerRegistry } from './peerCoverageSearch';

export { createPeerApi } from './peerCoverageApi';
export { coverageDigest, coverageSettings } from './peerCoverage';

function platformUnavailable(error: unknown): Error {
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    (wrapped as Error & { coverageFailureKind?: string }).coverageFailureKind = 'platform_unavailable';
    if (error instanceof PeerPlatformUnavailable) {
        (wrapped as Error & { coverageFailureReason?: string }).coverageFailureReason = error.reason;
    } else if (typeof (error as { coverageFailureReason?: unknown } | undefined)?.coverageFailureReason === 'string') {
        (wrapped as Error & { coverageFailureReason?: string }).coverageFailureReason = (error as { coverageFailureReason: string }).coverageFailureReason;
    }
    return wrapped;
}
export async function runPeerCuration(input: {
    candidates: CoverageCandidate[]; settings: CoverageSettings; cookie: string;
    evidencePath: string; statePath: string; support: boolean; skipEditorialAssessment?: boolean;
    searchQueries?: (candidate: CoverageCandidate, modelQueries: unknown, limit: number) => string[];
    searchPlan?: (candidate: CoverageCandidate, modelQueries: unknown, limit: number) => CoverageSearch[];
    rerankPeers?: boolean;
    streamerRegistry?: CoverageStreamerRegistry;
}, request: (phase: string, prompt: string) => Promise<string>, api: PeerApi = createPeerApi(input.cookie)): Promise<CoverageDecision[]> {
    const save = (decisions: CoverageDecision[]) => writeCoverageJson(input.evidencePath, { version: 1,
        checkedAt: new Date().toISOString(), scope: 'bounded_platform_subtitle_comparison',
        assessmentMinScore: coverageSettings(input.settings).minScore, candidates: input.candidates, decisions });
    if (!input.candidates.length) { await save([]); return []; }
    let uid: string;
    try { uid = await api.accountId(); }
    catch {
        const decisions: CoverageDecision[] = input.candidates.map(candidate => ({ candidateId: candidate.id,
            inputDigest: coverageDigest(candidate), status: 'needs_review', failureKind: 'platform_unavailable',
            reason: '平台登录态或检索不可用，待核同题覆盖' }));
        await save(decisions); return decisions;
    }
    const cache = new Map<string, Awaited<ReturnType<PeerApi['read']>>>();
    const searches = new Map<string, PeerVideo[]>();
    return curateCandidates(input.candidates, input.settings, {
        accountId: uid, search: async (query, limit, options) => {
            const key = JSON.stringify([query, limit, options]);
            if (!searches.has(key)) {
                try { searches.set(key, await api.search(query, limit, options)); }
                catch (error) { throw platformUnavailable(error); }
            }
            return searches.get(key)!;
        }, request, save,
        read: async video => {
            if (!cache.has(video.bvid)) cache.set(video.bvid, await api.read(video));
            return cache.get(video.bvid)!;
        },
        support: video => input.support ? supportPeer(video, input.settings, api, input.statePath)
            : Promise.resolve({ status: 'disabled', reason: '仅规划或只读核查，没有执行互动' })
    }, { skipEditorialAssessment: input.skipEditorialAssessment, searchQueries: input.searchQueries,
        searchPlan: input.searchPlan || (input.searchQueries ? undefined : (candidate, modelQueries, limit) =>
            buildCoverageSearchPlan(candidate, modelQueries, limit, coverageSettings(input.settings).maxSearchResults, input.streamerRegistry)),
        rerankPeers: input.rerankPeers ? async (candidate: CoverageCandidate, peers: PeerVideo[]) => {
            const ranked = new Map<string, { relevant: boolean; score: number; reason: string }>();
            for (let offset = 0; offset < peers.length; offset += 20) {
                const batch = peers.slice(offset, offset + 20);
                const value = parseModelJson(await request(`rerank-${candidate.id}-${offset / 20 + 1}`, relevanceRerankPrompt(candidate, batch)));
                const rows = Array.isArray(value) ? value : value?.items;
                if (!Array.isArray(rows)) throw new Error('invalid_peer_relevance_rerank');
                for (const row of rows) {
                    if (!row || typeof row.bvid !== 'string' || !batch.some(peer => peer.bvid === row.bvid)) continue;
                    const score = Number(row.score);
                    if (typeof row.relevant !== 'boolean' || !Number.isInteger(score) || score < 0 || score > 100
                        || typeof row.reason !== 'string' || !row.reason.trim()) continue;
                    ranked.set(row.bvid, { relevant: row.relevant && score >= 60, score, reason: row.reason.trim().slice(0, 300) });
                }
            }
            if (ranked.size !== peers.length) throw new Error('invalid_peer_relevance_rerank');
            return ranked;
        } : undefined });
}

/** Source-CLI facade: both producers supply parsed original speech and the existing stage-request adapter. */
export async function curateClipWindows<T extends Record<string, any>>(clips: T[], input: {
    kind: 'own' | 'topic'; config: Record<string, any>; info: Record<string, any>; sourceSrt: string; sourceMedia: string;
    outputRoot: string; statePath: string; segments: Array<{ start: number; end: number; text: string }>; planOnly?: boolean;
}, request: (phase: string, prompt: string) => Promise<string>, api?: PeerApi): Promise<T[]> {
    const settings = input.config.clipCuration;
    if (!settings?.enabled || input.kind === 'own' && !settings.roomIds?.map(String).includes(String(input.info.roomId))
        || input.kind === 'topic' && settings.includeKeywordTopics !== true) return clips;
    const hashFile = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const sourceSrtSha256 = await hashFile(input.sourceSrt);
    const policy = coverageSettings(settings);
    // Peer coverage is an independent duplicate check. A topic can be pending
    // preflight because of an unresolved wording/attribution issue and still
    // benefit from seeing an existing Bilibili clip in the review page.
    const eligible = clips.map((clip, index) => ({ clip, index })).filter(({ clip }) => input.kind === 'topic'
        ? Number.isFinite(Number((clip.window || clip).start)) && Number.isFinite(Number((clip.window || clip).end))
            && Number((clip.window || clip).end) > Number((clip.window || clip).start)
        : ['model_global_rerank', 'model_full_context', 'model_chunked'].includes(clip.selectionSource)
            && (clip.globalSelection?.score ?? (clip.selectionSource === 'model_chunked' ? clip.modelScore : clip.score)) >= policy.minScore);
    if (input.kind === 'own') eligible.sort((a, b) => (b.clip.globalSelection?.score ?? b.clip.modelScore ?? b.clip.score)
        - (a.clip.globalSelection?.score ?? a.clip.modelScore ?? a.clip.score) || a.clip.start - b.clip.start);
    const candidates: CoverageCandidate[] = eligible.map(({ clip, index }) => {
        const window = clip.window || clip;
        return { id: String(index + 1), roomId: String(input.info.roomId), host: String(input.info.streamerName || input.info.roomName || ''),
            source: input.sourceMedia, start: window.start, end: window.end, title: clip.aiTitle || clip.title || clip.copy?.title || '',
            cues: input.segments.filter(row => row.start >= window.start - .001 && row.end <= window.end + .001)
                .map((row, cueIndex) => ({ id: `S${cueIndex + 1}`, start: row.start, end: row.end, text: row.text })) };
    });
    const evidencePath = path.join(input.outputRoot, 'peer_coverage', `${input.kind}-${randomUUID()}.json`);
    const assessmentPolicy = input.kind === 'own' && settings.ownMinAssessmentScore !== undefined
        ? { ...policy, minScore: settings.ownMinAssessmentScore } : policy;
    const decisions = await runPeerCuration({ candidates, settings: assessmentPolicy, cookie: input.config.bilibili?.cookie || '', evidencePath,
        statePath: input.statePath,
        support: !input.planOnly, rerankPeers: true, streamerRegistry: input.config.ai?.streamerRegistry }, request, api);
    if (await hashFile(input.sourceSrt) !== sourceSrtSha256) throw new Error('Source subtitles changed during peer coverage check');
    const evidenceSha256 = await hashFile(evidencePath);
    const byIndex = new Map(eligible.map(({ index }, position) => [index, position]));
    return clips.map((clip, index) => {
        const position = byIndex.get(index);
        if (position === undefined) return clip;
        return { ...clip, curation: { version: 1, ...decisions[position], evidencePath, evidenceSha256,
            sourceSrtSha256, sourceMediaPath: input.sourceMedia,
            sourceWindow: { start: candidates[position].start, end: candidates[position].end } } };
    });
}
