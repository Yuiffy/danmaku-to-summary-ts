import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ConfigProvider } from '../../../core/config/ConfigProvider';
import { BilibiliConfigHelper } from '../BilibiliConfigHelper';
import { approvedRecordingEvent } from './RecordingEventReply';
import { prepareEventGoodnight } from '../../../scripts/recording_event_goodnight';
import * as campaign from '../../../workflows/clipping/ownCampaign';

const config: any = {
  ai: { roomSettings: { '42': { enableDelayedReply: false }, '45': { enableDelayedReply: true } } },
  bilibili: { delayedReply: { enabled: true, delayMinutes: 2 } },
  recordingEvents: [{ enabled: true, campaignId: 'game', roomIds: ['42', '45'], enableGoodnight: true }],
  ownStreamClips: { campaigns: [{ enabled: true, id: 'game', roomIds: ['42'], requiredGames: ['Game'],
    startsAt: '2026-05-05T00:00:00+08:00', endsAt: '2026-05-06T06:00:00+08:00' }] }
};
const now = Date.parse('2026-05-06T00:10:00+08:00');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('only actual play with matching speaker subtitles and XML can enable a temporary reply', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'event-goodnight-'));
  const base = path.join(directory, '录制-42-20260505-200000-123-Game_merged');
  const text = base + '.speaker_晚安回复.md';
  const source = { mediaPath: base + '.flv', srtPath: base + '.speaker.srt', xmlPath: base + '.xml', roomId: '42' };
  const end = new Date(now - 120_000);
  jest.spyOn(ConfigProvider, 'getConfig').mockReturnValue(config);
  jest.spyOn(Date, 'now').mockReturnValue(now);
  try {
    fs.writeFileSync(source.srtPath, 'subtitles');
    fs.writeFileSync(source.xmlPath, 'chat');
    const prepare = jest.fn(async () => {
      fs.writeFileSync(base + '_FULL_LIVE_CONTEXT.json', JSON.stringify({ schemaVersion: 1, roomId: '42',
        sourceText: 'source', sourceSha256: hash('source'), sharedPrefix: 'prefix', sharedPrefixSha256: hash('prefix'),
        inputSources: { srtSha256: hash('subtitles'), xmlSha256: hash('chat') } }));
      fs.writeFileSync(base + '_LIVE_CONTENT.json', JSON.stringify({ schemaVersion: 1, status: 'success', roomId: '42',
        source: { promptVersion: 2, coverage: 'full_srt_and_merged_danmaku',
          sourceSha256: hash('source'), sharedPrefixSha256: hash('prefix') }, content: { games: ['Game'] } }));
      return {};
    });
    expect(approvedRecordingEvent(config, '42', text, end, now)).toBeUndefined();
    expect(await prepareEventGoodnight(config, source, now, () => campaign, prepare)).toBe(true);
    expect(await prepareEventGoodnight(config, source, now, () => campaign, prepare)).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(BilibiliConfigHelper.getDelayedReplySettings('42', text, end)).toMatchObject({ recordingEventId: 'game' });
    expect(BilibiliConfigHelper.getDelayedReplySettings('42')).toBeNull();
    expect(BilibiliConfigHelper.getDelayedReplySettings('45')).toMatchObject({ anchorEnabled: true });
    expect(approvedRecordingEvent(config, '42', text, undefined, now)).toBeUndefined();
    expect(approvedRecordingEvent(config, '42', text, end, now + 86400000)).toBeUndefined();
    const summary = JSON.parse(fs.readFileSync(base + '_LIVE_CONTENT.json', 'utf8'));
    summary.content = { games: ['Other'], overview: 'Game' };
    fs.writeFileSync(base + '_LIVE_CONTENT.json', JSON.stringify(summary));
    expect(await prepareEventGoodnight(config, source, now, () => campaign, prepare)).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(BilibiliConfigHelper.getDelayedReplySettings('42', text, end)).toBeNull();
    await prepare();
    fs.appendFileSync(source.xmlPath, 'changed');
    expect(BilibiliConfigHelper.getDelayedReplySettings('42', text, end)).toBeNull();
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
