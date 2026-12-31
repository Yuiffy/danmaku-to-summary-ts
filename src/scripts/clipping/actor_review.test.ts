export {};
const { buildSubtitleEvidence } = require('./subtitle_evidence');
const { attributionRisk, buildActorReviewPacket, validateActorReview, parseActorReviews,
  applyActorReview, finalizeActorReview, copyDigest, actorReviewPrompt } = require('./actor_review');
const { reviewClipActors } = require('./actor_review_runner');
const generator = require('../ai_text_generator');
const context = { people: [
  { id: 'host', label: 'Host', names: ['Host'], preferredName: 'Host', sourceHost: true, presence: 'source_host' },
  { id: 'guest', label: 'Guest', names: ['Guest', 'GuestClip'], preferredName: 'GuestClip', sourceHost: false, presence: 'planned' }
] };
const voice = (label: string) => ({ version: 1, status: 'row_supported', identityVerified: true, label, observations: [
  { start: 0, end: 10, label, scope: 'row', row: { label, accepted: true, score: .7, margin: .15 } }
] });
const source = buildSubtitleEvidence([{ start: 0, end: 10, text: 'I asked Mimi about it.', speakerEvidence: voice('Guest') },
  { start: 10, end: 20, text: 'That was surprising.', speakerEvidence: voice('Host') }], { groupSegments: false });
const clip = { start: 0, end: 10, title: 'Host asked Mimi', coverText: 'The question', description: 'Host asked Mimi.',
  grounding: { sourceKind: 'recount' } };
const packet = () => buildActorReviewPacket(clip, 'c1', source, [{ time: 15, text: 'Guest!' }], context);
const good = () => ({ clipId: 'c1', decision: 'repair', copy: { title: 'GuestClip asked Mimi',
  coverText: 'A question', description: 'GuestClip recalled asking Mimi.' },
  claims: [{ fields: ['title', 'coverText', 'description'], action: 'asked', narrator: 'Guest', actor: 'GuestClip', target: 'Mimi',
    sourceKind: 'recount', identityBasis: 'voice', speakerCueIds: ['G1'], cueIds: ['G1'] }], evidenceDanmakuIds: [] });

describe('independent action attribution review', () => {
  test('precision copy can only cite retained speech and chat, while dropped dialogue stays visible as context', async () => {
    const evidence = buildSubtitleEvidence([
      { start: 0, end: 10, text: 'I asked Mimi about it.', speakerEvidence: voice('Guest') },
      { start: 10, end: 15, text: 'An unrelated tangent.' },
      { start: 15, end: 20, text: 'Mimi answered.' }
    ], { groupSegments: false });
    const sample = { ...clip, end: 20, topicEditPlan: { sourceSha256: evidence.sourceSha256, sourceStart: 0, sourceEnd: 20,
      ranges: [{ start: 0, end: 10, action: 'keep' }, { start: 10, end: 15, action: 'drop' }, { start: 15, end: 20, action: 'keep' }] } };
    const chat = [{ time: 11, text: '排除' }, { time: 18, text: '保留' }];
    const packet = buildActorReviewPacket(sample, 'c1', evidence, chat, context, { precisionCitations: true });
    expect(packet.data.speech).toContain('An unrelated tangent.');
    expect(packet.data.inRangeCueIds).toEqual(['G1', 'G3']);
    expect([...packet.danmakuIds]).toEqual(['D2']);
    const invalid = good(); invalid.claims[0].cueIds.push('G2');
    expect(validateActorReview(invalid, packet)).toContain('invalid_action_citation:1');
    expect(buildActorReviewPacket(sample, 'c1', evidence, chat, context).data.inRangeCueIds).toContain('G2');
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt: string) => {
      expect(prompt).toContain('"precisionKeepOnly":true');
      expect(prompt).toContain('"inRangeCueIds":["G1","G3"]');
      return { text: JSON.stringify({ reviews: [good()] }), meta: { attempts: [] } };
    });
    try {
      const [result] = await reviewClipActors([sample], { participantContext: context }, chat, evidence, { roomId: '1' },
        { editorialStyles: { enabled: true, mode: 'precision' }, attribution: { enabled: true, roomIds: ['1'], maxRequests: 1 },
          ai: { enabled: true, selectionCacheEnabled: false } }, { ai: { text: { provider: 'daiYu' } } }, {});
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.attributionReview.status).toBe('passed');
    } finally { spy.mockRestore(); }
  });
  test('a continuous retelling supplies nearby setting while outside actions remain uncitable', () => {
    const evidence = buildSubtitleEvidence([{ start: 12, end: 15, text: 'I was on a plane.' },
      { start: 40, end: 50, text: 'The child said that.' }], { groupSegments: false });
    const prepared = buildActorReviewPacket({ ...clip, start: 40, end: 50 }, 'c1', evidence, [], context, { contextSeconds: 12 });
    expect(prepared.data.speech).toContain('I was on a plane.');
    expect(prepared.data.inRangeCueIds).toEqual(['G2']);
    const review = good(); review.claims[0].cueIds = ['G1'];
    expect(validateActorReview(review, prepared).length).toBeGreaterThan(0);
  });
  test('an accepted acoustic candidate cannot be cited as verified identity or resurrected during repair', () => {
    const unverified = buildSubtitleEvidence([{ start: 0, end: 10, text: 'I asked Mimi about it.',
      speakerEvidence: { ...voice('Guest'), identityVerified: false } }], { groupSegments: false });
    const prepared = buildActorReviewPacket(clip, 'c1', unverified, [], context);
    expect(prepared.data.voiceCitations).toEqual([]);
    expect(prepared.data.speech).toContain('[V=?]');
    expect(validateActorReview(good(), prepared)).toContain('speaker_citation_conflict:1');
  });
  test('a publication repair cannot replace the title selected from operator feedback', () => {
    const requested = good().copy.title;
    const prepared = buildActorReviewPacket({ ...clip, title: requested,
      publicationRepairFeedback: { operatorIntent: { requestedCopy: { title: requested } } } },
      'c1', source, [], context);
    const rewritten = good(); rewritten.copy.title = 'GuestClip recalled a question to Mimi';
    expect(validateActorReview(rewritten, prepared)).toContain('operator_title_changed');
    expect(applyActorReview(prepared, rewritten)).toMatchObject({ title: requested, publicCopyPending: true });
    expect(validateActorReview(good(), prepared)).toEqual([]);
  });
  test('a required review survives a revision even when the new copy has no heuristic risk', () => {
    const value = { start: 10, end: 20, title: '普通聊天', description: '今天聊天', coverText: '聊天',
      attributionRequired: true, grounding: { sourceKind: 'live_speech' } };
    expect(attributionRisk(value, source, context)).toContain('required_attribution_review');
    expect(attributionRisk({ ...value, attributionRequired: false }, source, context)).not.toContain('required_attribution_review');
  });
  test('carries automatic word normalization as data, without promoting it to speaker identity proof', () => {
    const evidence = buildSubtitleEvidence([{ start: 0, end: 10, text: 'Guest asked Mimi.',
      asrEvidence: { proofreading: { edits: [{ from: 'Gust', to: 'Guest', method: 'curated_context' }] } } }]);
    const prepared = buildActorReviewPacket(clip, 'c1', evidence, [], context);
    expect(prepared.data.automaticNormalizations[0]).toMatchObject({ cueId: 'G1', method: 'curated_context' });
    expect(actorReviewPrompt([prepared], context)).toContain('不是人工听写真值或声纹身份凭据');
    const review = good();
    expect(validateActorReview(review, prepared)).toContain('speaker_citation_conflict:1');
  });
  test('repairs actor without altering boundaries, with a content-bound review record', () => {
    expect(validateActorReview(good(), packet())).toEqual([]);
    const updated = applyActorReview(packet(), good());
    expect(updated).toMatchObject({ start: 0, end: 10, title: 'GuestClip asked Mimi', publicCopyPending: false });
    expect(updated.attributionReview.copyDigest).toBe(copyDigest(updated));
    expect(updated.attributionReview.originalCopy.title).toBe('Host asked Mimi');
  });
  test('rejects host attribution contradicting the cited voice even if the model says accept', () => {
    const bad = good();
    bad.claims[0].narrator = 'Host'; bad.claims[0].actor = 'Host';
    expect(validateActorReview(bad, packet())).toContain('speaker_citation_conflict:1');
  });
  test('cannot borrow a speaker cue or audience reaction outside the output window', () => {
    const bad = good();
    bad.claims[0].speakerCueIds = ['G2']; bad.evidenceDanmakuIds = ['D1'];
    expect(validateActorReview(bad, packet())).toEqual(expect.arrayContaining(['missing_speaker_citation:1', 'unseen_danmaku:D1', 'danmaku_outside_clip:D1']));
  });
  test('confirmed guest must be named in title, not just the description', () => {
    const bad = good(); bad.copy.title = 'Someone asked Mimi';
    expect(validateActorReview(bad, packet())).toContain('guest_name_missing_from_title:1');
  });
  test('normalizes an explicit formal name before validation without guessing a new identity', () => {
    const review = good(); review.copy.title = 'Guest asked Mimi';
    const [normalized] = parseActorReviews({ text: JSON.stringify({ reviews: [review] }) }, [packet()]);
    expect(normalized.copy.title).toBe('GuestClip asked Mimi');
    expect(validateActorReview(normalized, packet())).toEqual([]);
  });
  test('known retelling targets must not be anonymized just because they are not present or speaking', () => {
    const namedContext = { people: [context.people[0], { id: 'shiori', label: '栞栞', preferredName: '小栞',
      names: ['栞栞', '小栞'], sourceHost: false, presence: 'mentioned_only' }] };
    const evidence = buildSubtitleEvidence([{ start: 0, end: 10, text: '我问栞栞要不要去韩国，她答应了。',
      speakerEvidence: voice('Host') }]);
    const p = buildActorReviewPacket({ ...clip, title: 'Host invited someone', description: 'Host recalled an invitation.' }, 'c1', evidence, [], namedContext);
    const review = { clipId: 'c1', decision: 'repair', copy: { title: 'Host邀请对方去韩国', description: 'Host回忆邀请朋友去韩国。', coverText: '韩国之行\n一次邀约' },
      claims: [{ fields: ['title', 'coverText', 'description'], action: 'asked', narrator: 'Host', actor: 'Host', target: '栞栞',
        sourceKind: 'recount', identityBasis: 'voice', speakerCueIds: ['G1'], cueIds: ['G1'] }], evidenceDanmakuIds: [] };
    expect(validateActorReview(review, p)).toEqual([
      'known_person_anonymized:target:title:shiori:1', 'known_person_anonymized:target:description:shiori:1'
    ]);
    expect(applyActorReview(p, review).publicCopyPending).toBe(true);
    for (const name of ['小栞', '栞栞']) {
      review.copy.title = `Host邀请${name}去韩国`;
      review.copy.description = `Host回忆邀请${name}去韩国，对方答应了。`;
      expect(validateActorReview(review, p)).toEqual([]);
    }
    const prompt = actorReviewPrompt([p], namedContext);
    expect(prompt).toContain('允许有原文依据的自然概括');
    expect(prompt).toContain('人工选定的标题也按此标准审核并逐字保留');
    expect(prompt).toContain('一次清楚提及即可');
    expect(prompt).toContain('凭空添加的误会');
    expect(prompt).toContain('紧邻原字幕上下文可确认普通地点或时间背景');
    expect(prompt).toContain('允许省去口头重复');
    expect(prompt).toContain('不能拼接不同人物的话');
    expect(prompt).toContain('不得新增“当面”');
    expect(prompt).toContain('动物、昆虫、物品不是待实名的人物');
    expect(prompt).toContain('被提及者、转述对象');
    expect(prompt).toContain('本人未出声不意味着故事对象无法具名');
    expect(prompt).toContain('不机械替换代词');
  });
  test('unproven targets and genuinely generic references never force a known name into copy', () => {
    const namedContext = { people: [context.people[0], { id: 'shiori', label: '栞栞', preferredName: '小栞',
      names: ['栞栞', '小栞'], sourceHost: false, presence: 'mentioned_only' }] };
    const evidence = buildSubtitleEvidence([{ start: 0, end: 10, text: '我问一个朋友要不要一起去，朋友答应了。', speakerEvidence: voice('Host') }]);
    const p = buildActorReviewPacket({ ...clip, title: 'Host invited someone', description: 'Host recalled an invitation.' }, 'c1', evidence,
      [{ time: 2, text: '栞栞?' }], namedContext);
    const review = { clipId: 'c1', decision: 'repair', copy: { title: 'Host邀请朋友同行', description: 'Host回忆邀请对方一起去。', coverText: '一起出行\n一次邀约' },
      claims: [{ fields: ['title', 'coverText', 'description'], action: 'asked', narrator: 'Host', actor: 'Host', target: '栞栞',
        sourceKind: 'recount', identityBasis: 'voice', speakerCueIds: ['G1'], cueIds: ['G1'] }], evidenceDanmakuIds: [] };
    expect(validateActorReview(review, p)).toContain('unproven_target:1');
    expect(validateActorReview(review, p).some(issue => issue.startsWith('known_person_anonymized'))).toBe(false);
    review.claims[0].target = null;
    expect(validateActorReview(review, p)).toEqual([]);
  });
  test('known target anonymity uses the existing bounded repair step', async () => {
    const namedContext = { people: [context.people[0], { id: 'guest', label: 'Guest', names: ['Guest', 'GuestClip'],
      preferredName: 'GuestClip', sourceHost: false, presence: 'mentioned_only' }] };
    const evidence = buildSubtitleEvidence([{ start: 0, end: 10, text: 'I asked Guest about it.', speakerEvidence: voice('Host') }]);
    const input = { ...clip, title: 'Host asked someone', description: 'Host recalled a question.', grounding: { sourceKind: 'recount' } };
    const first = { ...good(), copy: { title: 'Host asked someone', description: 'Host recalled asking the other person.', coverText: 'A question' },
      claims: [{ ...good().claims[0], narrator: 'Host', actor: 'Host', target: 'Guest' }] };
    const repaired = { ...first, copy: { ...first.copy, title: 'Host asked GuestClip', description: 'Host recalled asking GuestClip.' } };
    const calls: string[] = [];
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt: string) => {
      calls.push(prompt); return { text: JSON.stringify({ reviews: [calls.length === 1 ? first : repaired] }), meta: { attempts: [] } };
    });
    try {
      const result = await reviewClipActors([input], { participantContext: namedContext }, [], evidence, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], maxRequests: 2, dialogueEnabled: false }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, {});
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('known_person_anonymized:target:title:guest:1');
      expect(result[0].title).toBe('Host asked GuestClip');
      expect(result[0].attributionReview.status).toBe('passed');
    } finally { spy.mockRestore(); }
  });
  test('metadata and comments alone cannot verify a narrator', () => {
    const bad = good(); bad.claims[0].identityBasis = 'explicit_text';
    expect(validateActorReview(bad, packet())).toContain('unproven_narrator:1');
  });
  test('missing fields, duplicate clips, and unresolved named actions fail closed', () => {
    const bad = good(); bad.claims[0].fields = ['title']; bad.claims[0].identityBasis = 'unresolved';
    expect(validateActorReview(bad, packet())).toContain('uncovered_copy_field:description');
    expect(validateActorReview(bad, packet())).toContain('unresolved_named_actor:1');
    expect(() => parseActorReviews({ text: JSON.stringify({ reviews: [good(), good()] }) }, [packet()])).toThrow();
    expect(applyActorReview(packet(), { clipId: 'c1', decision: 'needs_review' }).publicCopyPending).toBe(true);
  });
  test('an identity repair cannot silently replace a question with a declaration', () => {
    const bad = good(); bad.claims[0].action = 'declared affection';
    expect(validateActorReview(bad, packet())).toContain('question_action_removed');
  });
  test('independent review can correct a mistaken question in old copy only with a literal in-window action citation', () => {
    const quote = '到时候你就知道对方是男的还是女的';
    const evidence = buildSubtitleEvidence([{ start: 0, end: 10, text: quote, speakerEvidence: voice('Guest') }]);
    const prepared = buildActorReviewPacket({ ...clip, title: 'GuestClip追问对方', description: '追问对方是男是女' }, 'c1', evidence, [], context);
    const review: any = { ...good(), copy: { title: 'GuestClip设想见面认出对方', coverText: '见面就知道了', description: 'GuestClip设想见面时知道对方的性别' },
      claims: [{ ...good().claims[0], action: '设想见面时知道对方性别', target: null, sourceKind: 'live_speech' }],
      originalQuestionCorrection: { reason: '原句是将来见面时知道的设想，没有实施追问', cueIds: ['G1'], quote } };
    expect(validateActorReview(review, prepared)).toEqual([]);
    for (const correction of [undefined, { ...review.originalQuestionCorrection, quote: '伪造的原话证据没有出现过' },
      { ...review.originalQuestionCorrection, cueIds: ['G2'] }]) {
      expect(validateActorReview({ ...review, originalQuestionCorrection: correction }, prepared)).toContain('question_action_removed');
    }
  });
  test('repair offers literal name context for the failed claim without auto-approving or borrowing outside cues', () => {
    const p = packet(), review = good(); review.claims[0].target = 'Mimi';
    const before = JSON.stringify(review);
    const feedback = require('./actor_review_feedback').repairFeedback(p, review, ['unproven_target:1']);
    expect(feedback.claims[0].nameCitationCandidates[0].candidates).toEqual([
      expect.objectContaining({ id: 'G1', text: 'I asked Mimi about it.' })]);
    expect(JSON.stringify(review)).toBe(before);
    const schema = require('./actor_review_schema').actorReviewResponseFormat([p]).schema;
    expect(schema.properties.reviews.items.anyOf[0].properties.originalQuestionCorrection.anyOf[0].properties.cueIds.items.enum).toEqual(['G1']);
  });
  test('past events cannot become live events merely by setting sourceKind to recount', () => {
    const review = good(); review.copy.description = '直播中现场追问米米';
    expect(validateActorReview(review, packet())).toContain('recount_as_live:description');
    review.copy.description = '回忆当时现场追问米米';
    expect(validateActorReview(review, packet())).not.toContain('recount_as_live:description');
  });
  test('single-host live speech does not trigger a new paid request', async () => {
    const parsed = { segments: [{ start: 0, end: 10, text: 'Hello there.' }], participantContext: { people: [context.people[0]] } };
    const evidence = buildSubtitleEvidence(parsed.segments);
    const sample = { ...clip, title: 'Hello', description: 'Hello', grounding: { sourceKind: 'live_speech' } };
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockRejectedValue(new Error('Unexpected request'));
    try {
      expect(attributionRisk(sample, evidence, parsed.participantContext)).toEqual([]);
      const diagnostics: any = {};
      const result = await reviewClipActors([sample], parsed, [], evidence, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'] }, ai: { enabled: true } }, { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(result[0]).toBe(sample);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
  test('neutral copy is not reviewed just because another participant appears elsewhere in the stream', () => {
    const local = buildSubtitleEvidence([{ start: 0, end: 10, text: 'The client crashed.', speakerEvidence: { status: 'unknown',
      observations: [{ label: 'UNKNOWN', scope: 'row_rejected' }] } }]);
    const neutral = { start: 0, end: 10, title: 'Client startup failed', description: 'A startup failure.', grounding: { sourceKind: 'live_speech' } };
    expect(attributionRisk(neutral, local, context)).toEqual([]);
    expect(attributionRisk({ ...neutral, title: 'Host crashed the client' }, local, context)).toContain('uncertain_speaker');
  });
  test('valid claim citations do not inherit uncertainty from an unrelated short response', () => {
    const evidence = buildSubtitleEvidence([{ start: 0, end: 10, text: 'Host has a new cup.', speakerEvidence: voice('Host') },
      { start: 10, end: 11, text: 'Uh.', speakerEvidence: { status: 'unknown', observations: [{ label: 'UNKNOWN', scope: 'row_rejected' }] } }], { groupSegments: false });
    const sample = { start: 0, end: 11, title: 'Host has a new cup', description: 'Host has a new cup.',
      grounding: { status: 'linked', sourceSha256: evidence.sourceSha256, subtitleIds: ['G1'], sourceKind: 'live_speech' } };
    expect(attributionRisk(sample, evidence, { people: [context.people[0]] })).toEqual([]);
    expect(attributionRisk({ ...sample, grounding: { ...sample.grounding, sourceSha256: 'old' } }, evidence, context)).toContain('uncertain_speaker');
    expect(attributionRisk({ ...sample, grounding: { ...sample.grounding, subtitleIds: ['G2'] } }, evidence, context)).toContain('uncertain_speaker');
  });
  test('budget exhaustion keeps the original clip for review instead of silently approving it', async () => {
    const diagnostics: any = {};
    const result = await reviewClipActors([clip], { participantContext: context }, [], source, { roomId: '1' },
      { attribution: { enabled: true, roomIds: ['1'], maxRequests: 0 }, ai: { enabled: true } }, {}, diagnostics);
    expect(result[0].publicCopyPending).toBe(true);
    expect(result[0].attributionReview.issues).toEqual(['actor_review_unavailable']);
    expect(result[0].title).toBe(clip.title);
  });
  test('post-review source, bounds, or packaging changes invalidate eligibility', () => {
    const updated = applyActorReview(packet(), good());
    const copy = good().copy;
    expect(finalizeActorReview({ copy, uploadReady: true }, updated, copy, source).uploadReady).toBe(true);
    expect(finalizeActorReview({ copy: { ...copy, title: 'Changed' }, uploadReady: true }, updated, copy, source).uploadReady).toBe(false);
    expect(finalizeActorReview({ copy, uploadReady: true }, { ...updated, end: 11 }, copy, source).uploadReady).toBe(false);
  });
  test('makes at most one repair for explicit validation issues, counting both requests', async () => {
    const first = good(); first.copy.title = 'Someone asked Mimi';
    const calls: string[] = [];
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt: string) => {
      calls.push(prompt);
      return { text: JSON.stringify({ reviews: [calls.length === 1 ? first : good()] }), meta: { attempts: [] } };
    });
    try {
      const diagnostics: any = {};
      const result = await reviewClipActors([clip], { participantContext: context }, [], source, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], maxRequests: 2 }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('guest_name_missing_from_title');
      expect(result[0].attributionReview.status).toBe('passed');
      expect(diagnostics.requests).toHaveLength(2);
      expect(diagnostics.attribution.requests).toBe(2);
    } finally { spy.mockRestore(); }
  });
  test('does not add independent analysis when the first actor review is already conclusive', async () => {
    const calls: string[] = [];
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt: string) => {
      calls.push(prompt); return { text: JSON.stringify({ reviews: [good()] }), meta: { attempts: [] } };
    });
    try {
      const diagnostics: any = {};
      const result = await reviewClipActors([clip], { participantContext: context }, [], source, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], dialogueEnabled: true, maxRequests: 3 }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(result[0].attributionReview.status).toBe('passed');
      expect(calls).toHaveLength(1);
      expect(diagnostics.attribution.requests).toBe(1);
    } finally { spy.mockRestore(); }
  });
  test('unresolved identity can receive fresh independent evidence and one repair, within the shared budget', async () => {
    const calls: string[] = [];
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt: string) => {
      calls.push(prompt);
      if (calls.length === 1) return { text: JSON.stringify({ reviews: [{ clipId: 'c1', decision: 'needs_review' }] }), meta: { attempts: [] } };
      if (calls.length === 2) {
        expect(prompt).not.toContain('Host asked Mimi');
        expect(prompt).not.toContain('[V=');
        return { text: JSON.stringify({ windows: [{ clipId: 'c1', multiSpeaker: 'yes', turns: [{ speakerId: 'guest', cueIds: ['G1'],
          anchorCueIds: ['G1','G2'], evidenceDanmakuIds: [], confidence: 'high', reason: 'Reciprocal source dialogue.' }] }] }), meta: { attempts: [] } };
      }
      const review = good(); review.claims[0].identityBasis = 'dialogue';
      return { text: JSON.stringify({ reviews: [review] }), meta: { attempts: [] } };
    });
    try {
      const diagnostics: any = {};
      const result = await reviewClipActors([clip], { participantContext: context }, [], source, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], dialogueEnabled: true, maxRequests: 3 }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(result[0].attributionReview.status).toBe('passed');
      expect(calls).toHaveLength(3);
      expect(diagnostics.requests.map((row: any) => row.phase)).toEqual(['actor-review-1','dialogue-evidence-2','actor-review-3-repair']);
    } finally { spy.mockRestore(); }
  });
  test('bounded concurrent batches preserve clip order and cannot exceed their shared request limit', async () => {
    let active = 0, peak = 0, calls = 0;
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (prompt: string) => {
      calls++; peak = Math.max(peak, ++active);
      const data = JSON.parse(prompt.split('\n').at(-1)!);
      await new Promise(resolve => setTimeout(resolve, data.clipId === 'c1' ? 25 : 5));
      active--;
      return { text: JSON.stringify({ reviews: [{ ...good(), clipId: data.clipId }] }), meta: { attempts: [] } };
    });
    try {
      const diagnostics: any = {};
      const input = [1,2,3].map(index => ({ ...clip, testIndex: index }));
      const result = await reviewClipActors(input, { participantContext: context }, [], source, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], batchSize: 1, concurrency: 2, maxRequests: 2 }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(peak).toBe(2);
      expect(calls).toBe(2);
      expect(result.map((item: any) => item.testIndex)).toEqual([1,2,3]);
      expect(result.map((item: any) => item.attributionReview.status)).toEqual(['passed','passed','needs_review']);
      expect(diagnostics.attribution.requests).toBe(2);
    } finally { spy.mockRestore(); }
  });
  test('unregistered local participant clues can request dialogue analysis without certifying presence', async () => {
    const mentioned = { people: context.people.map((person: any) => ({ ...person,
      presence: person.sourceHost ? 'source_host' : 'mentioned_only' })) };
    const evidence = buildSubtitleEvidence([{ start: 0, end: 5, text: 'Guest, did you ask Mimi?' },
      { start: 5, end: 10, text: 'Yes, Host, I asked Mimi.' }], { groupSegments: false });
    let calls = 0;
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async () => {
      calls++;
      const text = calls === 2 ? { windows: [{ clipId: 'c1', multiSpeaker: 'uncertain', turns: [] }] }
        : { reviews: [{ clipId: 'c1', decision: 'needs_review' }] };
      return { text: JSON.stringify(text), meta: { attempts: [] } };
    });
    try {
      const diagnostics: any = {};
      const result = await reviewClipActors([clip], { participantContext: mentioned }, [], evidence, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], dialogueEnabled: true, maxRequests: 3 }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(diagnostics.requests.map((row: any) => row.phase)).toEqual(['actor-review-1', 'dialogue-evidence-2', 'actor-review-3-repair']);
      expect(result[0].publicCopyPending).toBe(true);
      expect(mentioned.people[1].presence).toBe('mentioned_only');
    } finally { spy.mockRestore(); }
  });
  test('elapsed budget prevents new batches and repair without cancelling an in-flight result', async () => {
    let now = 1000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const first = good(); first.copy.title = 'Someone asked Mimi';
    const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async () => {
      now += 1001;
      return { text: JSON.stringify({ reviews: [first] }), meta: { attempts: [] } };
    });
    try {
      const diagnostics: any = {};
      const result = await reviewClipActors([clip, clip], { participantContext: context }, [], source, { roomId: '1' },
        { attribution: { enabled: true, roomIds: ['1'], dialogueEnabled: true, batchSize: 1, concurrency: 1,
          maxRequests: 6, maxElapsedMs: 1000 }, ai: { enabled: true, selectionCacheEnabled: false } },
        { ai: { text: { provider: 'daiYu' } } }, diagnostics);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.every((item: any) => item.publicCopyPending)).toBe(true);
      expect(result[1].attributionReview.issues).toEqual(['actor_review_time_budget_exhausted']);
    } finally { spy.mockRestore(); clock.mockRestore(); }
  });
});

test('forwards a passing sibling exactly once while a separate repair is still pending', async () => {
  const order: string[] = [];
  const spy = jest.spyOn(generator, 'generateTextWithDaiYu')
    .mockResolvedValueOnce({ text: JSON.stringify({ reviews: [good(), { clipId: 'c2', decision: 'needs_review' }] }), meta: { attempts: [] } })
    .mockImplementationOnce(async () => {
      await new Promise(resolve => setImmediate(resolve));
      order.push('repair');
      return { text: JSON.stringify({ reviews: [{ ...good(), clipId: 'c2' }] }), meta: { attempts: [] } };
    });
  try {
    const result = await reviewClipActors([{ ...clip }, { ...clip }], { participantContext: context }, [], source, { roomId: '1' },
      { attribution: { enabled: true, roomIds: ['1'], batchSize: 2, concurrency: 1, maxRequests: 2 }, ai: { enabled: true, selectionCacheEnabled: false } },
      { ai: { text: { provider: 'daiYu' } } }, {}, { onBatchReviewed: async items => {
        for (const item of items) order.push(item.index + '-' + item.clip.attributionReview.status);
      } });
    expect(order).toEqual(['0-passed', 'repair', '1-passed']);
    expect(result).toHaveLength(2);
  } finally { spy.mockRestore(); }
});

test('a nested recheck cannot reset counters or take a scheduled sibling’s last request', async () => {
  const spy = jest.spyOn(generator, 'generateTextWithDaiYu').mockImplementation(async (_prompt, options) => ({
    text: JSON.stringify({ reviews: [{ ...good(), clipId: options.requestPhase === 'actor-review-1' ? 'c1' : 'c2' }] }),
    meta: { attempts: [] }
  }));
  try {
    const diagnostics: any = {};
    const review = (rows, hooks = {}) => reviewClipActors(rows, { participantContext: context }, [], source, { roomId: '1' },
      { attribution: { enabled: true, roomIds: ['1'], batchSize: 1, concurrency: 1, maxRequests: 2 },
        ai: { enabled: true, selectionCacheEnabled: false } }, { ai: { text: { provider: 'daiYu' } } }, diagnostics, hooks);
    let recheck;
    const result = await review([{ ...clip }, { ...clip }], { onBatchReviewed: async items => {
      if (items[0]?.index === 0) [recheck] = await review([{ ...clip }]);
    } });
    expect(recheck.attributionReview.status).toBe('needs_review');
    expect(result.map(item => item.attributionReview.status)).toEqual(['passed', 'passed']);
    expect(diagnostics.attribution).toMatchObject({ requests: 2, totalClips: 2, rechecks: 1, initialBatches: 2 });
    expect(spy).toHaveBeenCalledTimes(2);
  } finally { spy.mockRestore(); }
});
