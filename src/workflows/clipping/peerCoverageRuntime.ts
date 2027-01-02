import { CoverageCandidate, CoverageDecision, CoverageSettings, curateCandidates, coverageSettings, PeerVideo, relevanceRerankPrompt } from './peerCoverage';
import { parseModelJson } from '../text/json';
import { createPeerApi, PeerApi, PeerPlatformUnavailable } from './peerCoverageApi';
import { supportPeer, writeCoverageJson } from './peerSupport';
import { coverageDigest, EditorialAssessment, ASSESSMENT_GUIDANCE } from './peerCoverage';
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
    checkpoint?: 'precision' | 'upload';
    boundaryAssessment?: (candidate: CoverageCandidate) => EditorialAssessment | undefined;
    previousPeers?: (candidate: CoverageCandidate) => PeerVideo[];
    searchQueries?: (candidate: CoverageCandidate, modelQueries: unknown, limit: number) => string[];
    searchPlan?: (candidate: CoverageCandidate, modelQueries: unknown, limit: number) => CoverageSearch[];
    rerankPeers?: boolean;
    streamerRegistry?: CoverageStreamerRegistry;
}, request: (phase: string, prompt: string) => Promise<string>, api: PeerApi = createPeerApi(input.cookie)): Promise<CoverageDecision[]> {
    const save = (decisions: CoverageDecision[]) => writeCoverageJson(input.evidencePath, { version: 1,
        checkedAt: new Date().toISOString(), scope: 'bounded_platform_subtitle_comparison', checkpoint: input.checkpoint,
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
    }, { streamerRegistry: input.streamerRegistry, boundaryAssessment: input.boundaryAssessment, skipEditorialAssessment: input.skipEditorialAssessment, searchQueries: input.searchQueries, previousPeers: input.previousPeers,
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

export function coverageRequired(kind: 'own' | 'topic', settings: Record<string, any> | undefined, roomId: unknown): boolean {
    return settings?.enabled === true && (kind === 'topic' ? settings.includeKeywordTopics === true
        : settings.roomIds?.map(String).includes(String(roomId)) === true);
}

/** Reuse the paid search only when its report still describes this exact input.
 * This is an early production check. The upload worker independently verifies the final artifact. */
export async function verifyPrecisionCoverage(artifact: Record<string, any>, kind: 'own' | 'topic',
    settings: Record<string, any> | undefined, roomId: unknown): Promise<number | undefined> {
    if (!coverageRequired(kind, settings, roomId)) return;
    const { curation, source, window } = artifact;
    const base = coverageSettings(settings).minScore;
    const floor = kind === 'own' ? settings?.ownMinAssessmentScore ?? base : base;
    if (curation?.version !== 1 || curation.status !== 'original' || !Number.isFinite(curation.score)
        || curation.score < floor || curation.score > 100) throw new Error('精切前缺少已通过的选材和同题核查');
    const matches = (value: any) => value?.start === window.start && value?.end === window.end;
    if (!source?.srtPath || !source.mediaPath || !matches(curation.sourceWindow) || source.mediaPath !== curation.sourceMediaPath
        || String(artifact.roomId ?? roomId) !== String(roomId)) throw new Error('精切前同题核查窗口或录像已变化');
    const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const [srt, evidence] = await Promise.all([fs.readFile(source.srtPath), fs.readFile(curation.evidencePath)]);
    if (sha256(srt) !== curation.sourceSrtSha256 || sha256(evidence) !== curation.evidenceSha256)
        throw new Error('精切前同题核查的字幕或证据文件已变化');
    const report = JSON.parse(evidence.toString('utf8'));
    const candidates = report.candidates?.filter((row: CoverageCandidate) => row.id === curation.candidateId);
    const decisions = report.decisions?.filter((row: CoverageDecision) => row.candidateId === curation.candidateId);
    if (report.version !== 1 || candidates?.length !== 1 || decisions?.length !== 1
        || String(candidates[0].roomId) !== String(roomId) || !matches(candidates[0]) || candidates[0].source !== source.mediaPath
        || coverageDigest(candidates[0]) !== curation.inputDigest || decisions[0].inputDigest !== curation.inputDigest
        || decisions[0].status !== 'original' || !decisions[0].searches?.length || decisions[0].score !== curation.score
        || (curation.score < base && !(Number.isInteger(report.assessmentMinScore) && report.assessmentMinScore >= 0
            && report.assessmentMinScore <= curation.score))) throw new Error('精切前同题核查报告与当前素材不符');
    return Date.parse(report.checkedAt);
}

export const RECENT_COVERAGE_MS = 15 * 60 * 1000;

/** Boundary repairs and story expansions must not carry approval from the shorter window.
 * Serialize the occasional repeat searches even when two edit workers run together. */
export function createWindowRecheck(kind: 'own' | 'topic', settings: Record<string, any> | undefined,
    roomId: unknown, recheck: (clip: Record<string, any>, source: Record<string, any>) => Promise<Record<string, any>>,
    now = Date.now) {
    if (!coverageRequired(kind, settings, roomId)) return undefined;
    let tail: Promise<unknown> = Promise.resolve();
    return (baseline: Record<string, any>, window: { start: number; end: number }, title?: string, fresh = false) => {
        const task = tail.then(async () => {
            const checkedAt = await verifyPrecisionCoverage(baseline, kind, settings, roomId);
            const same = window.start === baseline.window.start && window.end === baseline.window.end;
            const age = now() - Number(checkedAt);
            if (same && (!fresh || age >= 0 && age < RECENT_COVERAGE_MS)) return { curation: baseline.curation };
            const score = baseline.publication?.score ?? baseline.globalSelection?.score ?? baseline.recommendationScore ?? baseline.score;
            const next = await recheck({ start: window.start, end: window.end, title: title || baseline.copy?.title || baseline.title,
                selectionSource: baseline.selectionSource || baseline.base?.selectionSource || baseline.candidate?.selectionSource,
                globalSelection: { score } }, baseline.source);
            const curation = next.curation;
            // The delayed baseline itself is now covered or pending. Persist its new
            // verdict for review, never replace an unchanged baseline with a failed expansion.
            if (same && curation && curation.status !== 'original') return { curation,
                ...(baseline.publication ? { publication: { ...baseline.publication, curation, selected: false,
                    reason: `curation_${curation.status}` } } : {}) };
            if (curation?.status !== 'original') throw new Error(`新窗口同题核查未通过，${curation?.reason || '没有可验证的核查结果'}`
                + (curation?.evidencePath ? `（${curation.evidencePath}）` : ''));
            await verifyPrecisionCoverage({ ...baseline, window, curation }, kind, settings, roomId);
            return { curation, ...(baseline.publication ? { publication: { ...baseline.publication,
                start: window.start, end: window.end, curation } } : {}) };
        });
        tail = task.catch(() => undefined);
        return task;
    };
}

// An in-memory symbol survives ordinary clip spreads but cannot be supplied by
// a stored plan, user metadata, or the detail model's JSON.
const assessed = Symbol('fresh-boundary-assessment');
type Speech = { start: number; end: number; text: string };
const binding = (roomId: string, title: string, cues: Speech[]) => createHash('sha256')
    .update(JSON.stringify([roomId, title, cues.map(row => [row.start, row.end, row.text])])).digest('hex');

export const boundaryAssessmentGuidance = ASSESSMENT_GUIDANCE
    + '对边界批准的每条素材，在该条JSON中另附assessment对象，含worthPublishing布尔值、整数score、短中文reason和字符串数组queries。'
    + '只依据获批窗口内的完整原话和所选标题评分，不借用窗口外内容。不值得发布也应如实批准完整边界。';

export function bindBoundaryAssessment(clip: Record<string, any>, roomId: unknown,
    groups: Array<{ id: string; items?: Speech[] }>, allowed: Set<string>) {
    const assessment = clip.boundaryReview?.assessment;
    if (clip.boundaryReview?.approved !== true || typeof assessment?.worthPublishing !== 'boolean'
        || !Number.isInteger(assessment.score) || assessment.score < 0 || assessment.score > 100
        || typeof assessment.reason !== 'string' || !assessment.reason.trim() || assessment.reason.length > 500
        || !Array.isArray(assessment.queries) || assessment.queries.length > 2
        || assessment.worthPublishing && !assessment.queries.length
        || assessment.queries.some((q: unknown) => typeof q !== 'string' || !q.trim() || q.length > 120)) return clip;
    const cues = groups.flatMap(group => allowed.has(group.id) ? group.items || [] : [])
        .filter(row => row.start >= clip.start - .001 && row.end <= clip.end + .001);
    if (!cues.length) return clip;
    return { ...clip, [assessed]: { key: binding(String(roomId), clip.title, cues),
        assessment: { worthPublishing: assessment.worthPublishing, score: assessment.score,
            reason: assessment.reason, queries: [...assessment.queries] } } };
}

/** Source-CLI facade: both producers supply parsed original speech and the existing stage-request adapter. */
export async function curateClipWindows<T extends Record<string, any>>(clips: T[], input: {
    kind: 'own' | 'topic'; config: Record<string, any>; info: Record<string, any>; sourceSrt: string; sourceMedia: string;
    outputRoot: string; statePath: string; segments: Array<{ start: number; end: number; text: string }>; planOnly?: boolean;
}, request: (phase: string, prompt: string) => Promise<string>, api?: PeerApi): Promise<T[]> {
    const settings = input.config.clipCuration;
    if (!coverageRequired(input.kind, settings, input.info.roomId)) return clips;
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
    const boundaryAssessment = (candidate: CoverageCandidate) => {
        if (input.kind !== 'own') return;
        const clip = clips[Number(candidate.id) - 1] as Record<PropertyKey, any>;
        const prior = clip?.[assessed];
        if (prior?.key === binding(candidate.roomId, candidate.title, candidate.cues)) return prior.assessment;
    };
    const decisions = await runPeerCuration({ candidates, boundaryAssessment, settings: assessmentPolicy, cookie: input.config.bilibili?.cookie || '', evidencePath,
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
