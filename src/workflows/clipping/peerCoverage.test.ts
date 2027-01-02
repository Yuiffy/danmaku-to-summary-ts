import { confirmedCoverage, CoverageCandidate, CoverageIO, curateCandidates, PeerVideo, relevanceRerankPrompt } from './peerCoverage';

const candidate: CoverageCandidate = { id: '1', roomId: '25788785', host: '岁己', source: 'source.mp4', start: 10, end: 50,
    title: '晕车的故事', cues: [
        { id: 'S1', start: 10, end: 20, text: '小时候我坐车总是晕车' },
        { id: 'S2', start: 20, end: 30, text: '后来发现看窗外就会好一点' },
        { id: 'S3', start: 30, end: 45, text: '最后一路看窗外终于没吐' } ] };
const peer: PeerVideo = { bvid: 'BV1234567890', aid: '123', ownerId: '456', title: '不同的标题', description: '',
    duration: 40, publishedAt: 1, complete: true, cues: candidate.cues.map((row, index) => ({ ...row, id: `P${index + 1}`, start: index * 10, end: index * 10 + 9 })) };
const comparison = { sameEvent: true, complete: true, quality: true, reason: '相同经历的起因和解决过程已完整覆盖',
    anchors: [{ sourceId: 'S1', peerId: 'P1', quote: '小时候我坐车总是晕车' },
        { sourceId: 'S2', peerId: 'P2', quote: '后来发现看窗外就会好一点' }],
    beats: { setup: { sourceId: 'S1', peerId: 'P1' }, development: { sourceId: 'S2', peerId: 'P2' }, payoff: { sourceId: 'S3', peerId: 'P3' } } };
const assessment = { worthPublishing: true, score: 95, reason: '有完整经历与解决办法', queries: ['岁己 晕车 看窗外'] };
function adapters(): CoverageIO & { [key: string]: any } {
    return { accountId: '999', search: jest.fn(async () => [peer]), read: jest.fn(async p => p),
        request: jest.fn(async phase => JSON.stringify(phase.startsWith('assess') ? assessment : comparison)),
        support: jest.fn(async () => ({ status: 'confirmed' })), save: jest.fn(async () => undefined) };
}
test('coverage requires independent exact anchors and complete story beats, never matching titles', () => {
    expect(confirmedCoverage(candidate, peer, comparison, '999')).toBe(true);
    expect(confirmedCoverage(candidate, peer, comparison, '456')).toBe(false);
    for (const change of [{ beats: {} }, { anchors: [{ ...comparison.anchors[0], quote: '虚构并不存在的原话' }, comparison.anchors[1]] },
        { complete: false }, { anchors: [comparison.anchors[0], comparison.anchors[0]] },
        { beats: { setup: comparison.beats.setup, development: comparison.beats.setup, payoff: comparison.beats.setup } },
        { beats: { ...comparison.beats, payoff: { sourceId: 'S3', peerId: 'P404' } } }]) {
        expect(confirmedCoverage(candidate, peer, { ...comparison, ...change }, '999')).toBe(false);
    }
});
test('confirmed other-author coverage is saved before support and frees a place for an original candidate', async () => {
    const io = adapters(), saved: any[] = [];
    io.save.mockImplementation(async rows => { saved.push(JSON.parse(JSON.stringify(rows))); });
    io.search.mockImplementation(async query => query.includes('另一个') ? [] : [peer]);
    io.request.mockImplementation(async (phase, prompt) => phase.startsWith('assess')
        ? JSON.stringify({ ...assessment, queries: [prompt.includes('"id":"2"') ? '岁己 另一个完整故事' : assessment.queries[0]] })
        : JSON.stringify(comparison));
    io.support.mockImplementation(async () => { expect(saved.at(-1)[0].status).toBe('covered'); return { status: 'confirmed' }; });
    const results = await curateCandidates([candidate, { ...candidate, id: '2', title: '另一个完整故事', cues: candidate.cues.map(cue => ({ ...cue, text: `另一个${cue.text}` })) }, { ...candidate, id: '3', title: '第三个完整故事', cues: candidate.cues.map(cue => ({ ...cue, text: `第三个${cue.text}` })) }], { maxStandalone: 1 }, io);
    expect(results.map(row => row.status)).toEqual(['covered', 'original', 'budget']);
    expect(io.support).toHaveBeenCalledTimes(1);
});

test('deterministic title and source-cue searches retain an unverified Bilibili hit for Web review', async () => {
    const io = adapters();
    io.request.mockImplementation(async phase => JSON.stringify(phase.startsWith('assess')
        ? { ...assessment, queries: ['完全无关的模型词'] }
        : comparison));
    io.search.mockImplementation(async query => query.includes(candidate.title) || query.includes('小时候我坐车总是晕车')
        ? [{ ...peer, title: '抢着发链接，最后才发现要中文版' }] : []);
    io.read.mockResolvedValue({ ...peer, complete: false, cues: [] });
    const [result] = await curateCandidates([candidate], {}, io);
    expect(result.status).toBe('needs_review');
    expect(result.matches).toEqual([expect.objectContaining({ bvid: peer.bvid, status: 'subtitle_unavailable',
        url: `https://www.bilibili.com/video/${peer.bvid}/` })]);
    expect(result.searches?.some(search => search.query.includes(candidate.title))).toBe(true);
    expect(io.support).not.toHaveBeenCalled();
});

test('a later platform failure preserves earlier search evidence for review', async () => {
    const io = adapters(); let calls = 0;
    io.search.mockImplementation(async () => { calls += 1; if (calls === 1) return [{ ...peer, complete: false, cues: [] }]; throw new Error('blocked'); });
    const [result] = await curateCandidates([candidate], {}, io);
    expect(result.status).toBe('needs_review');
    expect(result.matches?.[0]).toMatchObject({ bvid: peer.bvid, status: 'subtitle_unavailable' });
    expect(result.searches?.length).toBe(1);
});
test('different event with identical title is eligible; our own search hit never triggers interaction', async () => {
    const io = adapters();
    io.search.mockResolvedValue([{ ...peer, ownerId: '999' }, { ...peer, title: candidate.title }]);
    io.request.mockImplementation(async phase => JSON.stringify(phase.startsWith('assess') ? assessment
        : { sameEvent: false, complete: false, quality: true, reason: '同名主题但实际事件不同' }));
    expect((await curateCandidates([candidate], {}, io))[0].status).toBe('original');
    expect(io.read).toHaveBeenCalledTimes(1); expect(io.support).not.toHaveBeenCalled();
});
test('missing subtitles and unsupported positive matches remain unknown, not covered or clear', async () => {
    const io = adapters(); io.read.mockResolvedValue({ ...peer, cues: [], complete: false });
    expect((await curateCandidates([candidate], {}, io))[0].status).toBe('needs_review');
    io.read.mockResolvedValue(peer); io.request.mockImplementation(async phase => JSON.stringify(phase.startsWith('assess') ? assessment : { ...comparison, beats: {} }));
    expect((await curateCandidates([candidate], {}, io))[0].status).toBe('needs_review');
    expect(io.support).not.toHaveBeenCalled();
});
test('a long dated broadcast archive cannot substitute for a clip; a separate unverified edit still blocks', async () => {
    const io = adapters();
    const archive = { ...peer, title: '【主播】欢乐游戏（2026.12.03_2100）', description: '直播间：https://live.bilibili.com/123',
        duration: 11493, cues: [], complete: false };
    io.search.mockResolvedValue([archive]);
    io.read.mockResolvedValue(archive);
    expect((await curateCandidates([candidate], {}, io))[0]).toMatchObject({ status: 'original', matches: [{ status: 'irrelevant' }] });
    const edit = { ...archive, bvid: 'BV9876543210', title: archive.title + ' 高光合集' };
    io.search.mockResolvedValue([archive, edit]);
    io.read.mockImplementation(async video => video);
    expect((await curateCandidates([candidate], {}, io))[0]).toMatchObject({ status: 'needs_review',
        matches: [{ status: 'irrelevant' }, { status: 'subtitle_unavailable' }] });
    expect(io.support).not.toHaveBeenCalled();
});
test('a platform failure stops the batch and never becomes no matching clips', async () => {
    const io = adapters(); io.search.mockRejectedValue(new Error('blocked'));
    const results = await curateCandidates([candidate, { ...candidate, id: '2' }], {}, io);
    expect(results.every(row => row.status === 'needs_review')).toBe(true);
    expect(io.search).toHaveBeenCalledTimes(1); expect(io.support).not.toHaveBeenCalled();
});
test('zero worthwhile candidates is valid and performs no platform reads or writes', async () => {
    const io = adapters(); io.request.mockResolvedValue(JSON.stringify({ ...assessment, worthPublishing: false, score: 89 }));
    expect((await curateCandidates([candidate], {}, io))[0].status).toBe('rejected');
    expect(io.search).not.toHaveBeenCalled(); expect(io.support).not.toHaveBeenCalled();
});
test('manual coverage can skip editorial rejection and still use deterministic source searches', async () => {
    const io = adapters();
    io.request.mockImplementation(async phase => phase.startsWith('compare') ? JSON.stringify(comparison) : JSON.stringify({
        worthPublishing: false, score: 8, reason: '普通自动筛选会跳过', queries: []
    }));
    const [result] = await curateCandidates([candidate], {}, io, { skipEditorialAssessment: true });
    expect(result.status).toBe('covered');
    expect(io.request.mock.calls.some(([phase]) => String(phase).startsWith('assess'))).toBe(false);
    expect(io.search).toHaveBeenCalled();
});
test('AI relevance rerank filters broad streamer-name hits before subtitle comparison', async () => {
    const io = adapters();
    const unrelated = { ...peer, bvid: 'BV9999999999', title: '【影之刃零MOD】岁己角色MOD', description: '只是在简介中提到岁己' };
    const relevant = { ...peer, bvid: 'BV8888888888', title: candidate.title };
    io.search.mockResolvedValue([unrelated, relevant]);
    const [result] = await curateCandidates([candidate], {}, io, {
        rerankPeers: async (_candidate, peers) => new Map(peers.map(value => [value.bvid, value.bvid === relevant.bvid
            ? { relevant: true, score: 92, reason: '标题与核心事件高度相关' }
            : { relevant: false, score: 8, reason: '仅命中主播名，事件和看点不同' }]))
    });
    expect(result.status).toBe('covered');
    expect(io.read).toHaveBeenCalledTimes(1);
    expect(io.read).toHaveBeenCalledWith(expect.objectContaining({ bvid: relevant.bvid }));
    expect(result.matches).toEqual(expect.arrayContaining([
        expect.objectContaining({ bvid: unrelated.bvid, status: 'irrelevant' }),
        expect.objectContaining({ bvid: relevant.bvid, status: 'covered' })
    ]));
});
test('failed AI relevance rerank stays conservative instead of calling broad hits suspected matches', async () => {
    const io = adapters();
    io.search.mockResolvedValue([{ ...peer, title: '【影之刃零MOD】岁己角色MOD' }]);
    const [result] = await curateCandidates([candidate], {}, io, { rerankPeers: async () => { throw new Error('rerank unavailable'); } });
    expect(result.status).toBe('needs_review');
    expect(result.reason).not.toContain('疑似同题成片');
    expect(io.read).not.toHaveBeenCalled();
});
test('a failed like/favorite never converts confirmed coverage back into a duplicate upload', async () => {
    const io = adapters(); io.support.mockRejectedValue(new Error('timeout'));
    expect((await curateCandidates([candidate], {}, io))[0]).toMatchObject({ status: 'covered', support: { status: 'unavailable' } });
});

test('the same repeated phrase on two lines is not two independent anchors', () => {
    const repeated = { ...comparison, anchors: comparison.anchors.map((anchor, i) => ({
        ...anchor, quote: '小时候我坐车总是晕车' + (i ? '！' : '') })) };
    const rows = (cues: typeof candidate.cues) => cues.map(cue => ({ ...cue, text: repeated.anchors[0].quote }));
    expect(confirmedCoverage({ ...candidate, cues: rows(candidate.cues) }, { ...peer, cues: rows(peer.cues) }, repeated, '999')).toBe(false);
});

test('bounded candidates overlap model calls, serialize platform IO and commit by priority without overshooting', async () => {
    const io = adapters(), events: string[] = [];
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    let active = 0, peak = 0;
    io.request.mockImplementation(async phase => {
        events.push(phase);
        if (phase === 'assess-1') await first;
        return JSON.stringify(phase.startsWith('assess') ? assessment : comparison);
    });
    io.search.mockImplementation(async query => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return query === '事件2' ? [peer] : [];
    });
    io.save.mockImplementation(async rows => { events.push('save-' + rows.map(r => r.candidateId).join('')); });
    io.support.mockImplementation(async () => { events.push('support'); });
    const run = curateCandidates(['1', '2', '3', '4'].map(id => ({ ...candidate, id })),
        { candidateConcurrency: 3, maxStandalone: 2 }, io, { searchQueries: row => ['事件' + row.id] });
    await new Promise(resolve => setImmediate(resolve));
    // The second candidate was covered. Refill the freed slot before the slow first
    // one completes, without committing any interaction or evaluating a fourth.
    expect(events).toEqual(['assess-1', 'assess-2', `compare-2-${peer.bvid}`, 'assess-3']);
    release();
    const decisions = await run;
    expect(decisions.map(row => row.status)).toEqual(['original', 'covered', 'original', 'budget']);
    expect(peak).toBe(1);
    expect(events.indexOf('save-12')).toBeLessThan(events.indexOf('support'));
    expect(events).not.toContain('assess-4');
    expect(io.support).toHaveBeenCalledTimes(1);
});

test('an outage cancels queued platform reads and a corrupt model reply is isolated to its own candidate', async () => {
    const io = adapters();
    io.search.mockRejectedValue(new Error('unavailable'));
    const inputs = ['1', '2', '3', '4'].map(id => ({ ...candidate, id }));
    expect((await curateCandidates(inputs, { candidateConcurrency: 3 }, io)).every(row => row.status === 'needs_review')).toBe(true);
    expect(io.search).toHaveBeenCalledTimes(1);
    expect(io.support).not.toHaveBeenCalled();
    const healthy = adapters();
    healthy.request.mockResolvedValueOnce('malformed');
    healthy.search.mockResolvedValue([]);
    expect((await curateCandidates(inputs, { candidateConcurrency: 2 }, healthy)).map(row => row.status))
        .toEqual(['needs_review', 'original', 'original', 'original']);
    await expect(curateCandidates(inputs, { candidateConcurrency: 9 }, healthy)).rejects.toThrow(/candidateConcurrency/);
});

test('a failed evidence write stops support, even after a confirmed comparison', async () => {
    const io = adapters();
    io.save.mockRejectedValue(new Error('disk unavailable'));
    await expect(curateCandidates([candidate], {}, io)).rejects.toThrow(/disk unavailable/);
    expect(io.support).not.toHaveBeenCalled();
});

test('reranking retains event text without profile and room directories, including truncated search links', () => {
    const description = '小推车上认出了cos\n【栞栞的空间】https://space.bilibi\n米汀 https://live.bilibili.com/31368705';
    const prompt = relevanceRerankPrompt(candidate, [{ ...peer, description }]);
    expect(prompt).toContain('"description":"小推车上认出了cos"');
    expect(prompt).not.toContain('米汀');
});
