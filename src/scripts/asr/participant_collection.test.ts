const fs = require('fs');
const os = require('os');
const path = require('path');
const collection = require('./participant_collection');
const asr = require('./asr_backends');
const live = require('../live_generation_context');
import { QuestionCorpus } from '../../services/live-vote/questions/QuestionCorpus';

describe('participant discovery reaches ASR and reply context', () => {
  const config = { ai: { streamerRegistry: {
    host: { displayName: '房主', roomIds: ['1'], uid: '11', speakerLabels: ['房主'] },
    guest: { displayName: '嘉宾', roomIds: ['2'], speakerLabels: ['嘉宾'] },
    other: { displayName: '路过', roomIds: ['3'], speakerLabels: ['路过'] }
  } } };
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'participant-collection-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const filename = '录制-1-20260912-200000-001-和嘉宾联动';
  it('learns public memory after a stream and exposes scoped overview clues to bot readers', async () => {
    const file = path.join(dir, 'streamer.sqlite');
    const settings = { ai: { ...config.ai, streamerMemory: { enabled: true, streamerIds: ['host'], file } } };
    const srt = path.join(dir, filename + '.srt');
    fs.writeFileSync(srt, '1\n00:00:03,000 --> 00:00:05,000\n今天玩星海打到第三关啦\n');
    const model = jest.fn(async () => ({ text: JSON.stringify({ events: [{
      category: 'game', action: 'play', entity: '星海', progress: '第三关', targetDay: '', speaker: 'host', ids: ['T1']
    }] }) }));
    const result = await live.prepareLiveGenerationContext(path.join(dir, filename + '_AI_HIGHLIGHT.txt'), '1',
      settings, { srtPath: srt, fetcher, generateItinerary: model });
    expect(result.context.sources.streamerMemory).toMatchObject({ accepted: 1 });
    const read = async (root: string) => {
      const corpus = new QuestionCorpus({ enabled: true, providerConfigPath: '', recordingRoots: { '1': [root] },
        streamerMemoryFile: file }, { roomId: '1', question: '星海玩到哪了', askedAt: Date.parse('2026-09-13') },
      new AbortController().signal);
      try {
        const { overviews } = await corpus.overview({ date: null });
        const memory = overviews[0].memory;
        if (memory) expect(corpus.citation(memory[0].evidenceId)).toMatchObject({ roomId: '1', kind: 'live-overview' });
        return memory;
      } finally { await corpus.close(); }
    };
    const memory = await read(dir);
    expect(memory).toMatchObject([{ entity: '星海', progress: '第三关', time: '00:00:03' }]);
    expect(JSON.stringify(memory)).not.toMatch(/今天玩|\.srt|\.sqlite/u);
    expect(await read(path.join(dir, 'elsewhere'))).toBeUndefined();
  });
  const fetcher = async () => ({ success: true, data: { dynamics: [
    { id: 'current', publishTime: '2026-09-12T18:00:00+08:00', content: '今晚和嘉宾联动' },
    { id: 'tomorrow', publishTime: '2026-09-12T19:00:00+08:00', content: '明天和路过联动' }
  ] } });

  it('binds title and dynamic candidates to this recording without claiming they spoke', async () => {
    const media = path.join(dir, filename + '.flv'); fs.writeFileSync(media, 'media');
    const discovery = await collection.prepareParticipantDiscovery(media, config, { durationSeconds: 3600, fetcher });
    expect(discovery).toMatchObject({ mode: 'multi', modeStatus: 'planned', plannedParticipantIds: ['guest'],
      confirmedParticipantIds: [], constrainToRoster: false });
    expect(discovery.rejectedEvidence).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'event_day_mismatch' })]));
    const request = collection.mergeDiscoveryRequest(null, discovery);
    const summary = asr.summarizeAsrSpeakers({ backend: 'paraformer', segments: [
      { start: 0, end: 20, speaker: '路过', speaker_score: 0.9 },
      { start: 20, end: 45, speaker: '嘉宾', speaker_score: 0.99,
        speakerEvidence: { version: 1, status: 'mixed', label: null, observations: [] } }
    ] }, config, { roomId: '1', mediaPath: media, speakerRequest: request });
    expect(summary.appearedStreamerIds).toEqual(['other']);
    expect(summary.participants).toEqual(expect.arrayContaining([
      expect.objectContaining({ streamerId: 'guest', appeared: false, discoveryStatus: 'planned' }),
      expect.objectContaining({ streamerId: 'other', appeared: true, planned: false })
    ]));
    expect(summary.participantDiscovery.modeStatus).toBe('planned');
    const srt = path.join(dir, filename + '.srt'); fs.writeFileSync(srt, '');
    const highlight = path.join(dir, filename + '_AI_HIGHLIGHT.txt');
    const prepared = await live.prepareLiveGenerationContext(highlight, '1', config, { srtPath: srt, fetcher });
    expect(prepared.context.participantDiscovery.plannedParticipantIds).toEqual(['guest']);
    expect(live.formatLiveGenerationContext(prepared.context)).toContain('不能据此给某句字幕署名');
    fs.appendFileSync(media, 'replaced');
    expect(collection.loadParticipantDiscovery(srt, '1', config)).toBeNull();
  });

  it('uses a recording title when dynamics fail, and rejects copied or cross-room evidence', async () => {
    const media = path.join(dir, filename + '.flv'); fs.writeFileSync(media, 'media');
    const discovery = await collection.prepareParticipantDiscovery(media, config, { durationSeconds: 3600,
      fetcher: async () => { throw new Error('unavailable'); } });
    expect(discovery.mode).toBe('multi');
    expect(discovery.sources.dynamics).toBe('unavailable');
    expect(collection.loadParticipantDiscovery(media, '2', config)).toBeNull();
    const other = path.join(dir, 'other.flv'); fs.writeFileSync(other, 'media');
    fs.copyFileSync(collection.discoveryPath(media), collection.discoveryPath(other));
    expect(collection.loadParticipantDiscovery(other, '1', config)).toBeNull();
  });

  it('collects title/dynamic candidates for existing SRT-only reply workflows', async () => {
    const highlight = path.join(dir, filename + '_AI_HIGHLIGHT.txt');
    const prepared = await live.prepareLiveGenerationContext(highlight, '1', config, { fetcher });
    expect(prepared.context.participantDiscovery.plannedParticipantIds).toEqual(['guest']);
    expect(prepared.context.participantDiscovery.confirmedParticipantIds).toEqual([]);
  });

  it('preserves an explicit speaker request if automatic discovery is disabled or the media disappeared', async () => {
    const manual = { mode: 'planned_roster', hostStreamerId: 'host', plannedParticipantIds: ['guest'],
      participants: [{ streamerId: 'host' }, { streamerId: 'guest' }] };
    const media = path.join(dir, filename + '.flv');
    expect(await collection.prepareAsrSpeakerRequest(media,
      { ...config, asr: { participantDiscovery: { enabled: false } } }, { room_id: '1' }, 3600, manual)).toBe(manual);
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await collection.prepareAsrSpeakerRequest(media, config, { room_id: '1' }, 3600, manual)).toBe(manual);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('保留开放集识别'));
    } finally { warning.mockRestore(); }
  });

  it('uses original video for vision while keeping the ASR media binding and manual request', async () => {
    const media = path.join(dir, filename + '.wav'); fs.writeFileSync(media, 'audio');
    const originalVideo = path.join(dir, 'original-video.flv'); fs.writeFileSync(originalVideo, 'video');
    const dynamicFetch = jest.spyOn(live, 'fetchRecentDynamics').mockResolvedValue({ status: 'ok', dynamics: [] });
    const vision = jest.spyOn(require('./participant_visual'), 'collectParticipantVisualEvidence')
      .mockResolvedValue({ status: 'ready', evidence: [] });
    try {
      const request = await collection.prepareAsrSpeakerRequest(media,
        { ...config, asr: { participantDiscovery: { enabled: true, visual: { enabled: true } } } },
        { room_id: '1', sourceMediaPath: originalVideo }, 3600, { mode: 'speaker_once', hostStreamerId: 'host' });
      expect(vision).toHaveBeenCalledWith(originalVideo, expect.anything(), expect.objectContaining({
        roomId: '1', durationSeconds: 3600, sessionId: path.resolve(media)
      }));
      expect(request.mode).toBe('speaker_once');
      expect(request.plannedParticipantIds).toEqual(['guest']);
      expect(request.participantDiscovery.binding.sourceMediaPath).toBe(path.resolve(media));
    } finally { dynamicFetch.mockRestore(); vision.mockRestore(); }
  });

  it('learns a cross-room dynamic before ASR and passes candidates through source-bound reply context', async () => {
    const memoryConfig = { ...config, ai: { ...config.ai, itineraryMemory: {
      enabled: true, scope: 'selected', streamerIds: ['host', 'guest'], directory: path.join(dir, 'memory')
    } } };
    const media = path.join(dir, filename + '.flv'); fs.writeFileSync(media, 'media');
    const fetchDynamics = jest.spyOn(live, 'fetchRecentDynamics').mockImplementation(async (_c: any, room: any) => ({
      status: 'success', dynamics: String(room) === '2'
        ? [{ id: 'cross', publishTime: '2026-09-11T20:00:00+08:00', content: '明天房主和嘉宾在上海见面' }] : []
    }));
    const provider = jest.fn(async () => ({ text: JSON.stringify({ plans: [{ event: '上海会面', kind: 'meeting',
      participants: ['host', 'guest'], startDay: '2026-09-12', endDay: '2026-09-12', status: 'planned', location: '上海',
      citations: [{ id: 'Pcross', quote: '明天房主和嘉宾在上海见面' }] }] }) }));
    try {
      const discovered = await collection.prepareParticipantDiscovery(media, memoryConfig, {
        title: '普通杂谈', durationSeconds: 3600, generateItinerary: provider
      });
      expect(discovered.participants.find((p: any) => p.streamerId === 'guest')).toMatchObject({
        presence: 'historical_plan_only', status: 'candidate', planned: false
      });
      expect(collection.mergeDiscoveryRequest(null, discovered).rosterStreamerIds).toContain('guest');
      expect(discovered.confirmedParticipantIds).toEqual([]);
      const srt = path.join(dir, filename + '.srt'); fs.writeFileSync(srt, '');
      const result = await live.prepareLiveGenerationContext(path.join(dir, filename + '_AI_HIGHLIGHT.txt'), '1', memoryConfig, { srtPath: srt });
      expect(result.context.itineraryMemory.candidateIds).toEqual(['guest']);
      expect(live.formatLiveGenerationContext(result.context)).toContain('跨直播间行程候选');
      expect(provider).toHaveBeenCalledTimes(1);
    } finally { fetchDynamics.mockRestore(); }
  });
});
