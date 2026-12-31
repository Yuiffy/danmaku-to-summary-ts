import type { AppConfig } from '../../../core/config/ConfigInterface';
import { recordingEventFor, eventGoodnightGate } from '../../../core/media/RecordingEvent';
import { checkCampaignContent } from '../../../workflows/clipping/ownCampaign';

/** The webhook verifies the actual game and file hashes itself, even for a retried ready notification. */
export function approvedRecordingEvent(config: AppConfig, roomId: string | number, textPath?: string,
  liveEnd?: Date, now = Date.now(), check = checkCampaignContent): string | undefined {
  if (!textPath || !/_晚安回复\.md$/u.test(textPath) || !liveEnd || !(liveEnd.getTime() <= now)) return undefined;
  const event = recordingEventFor(config, roomId, textPath, now);
  const gate = eventGoodnightGate(event, roomId);
  if (!gate || !event || liveEnd.getTime() < event.start || liveEnd.getTime() >= event.processEnd) return undefined;
  const base = textPath.replace(/(?:\.speaker)?_晚安回复\.md$/u, '');
  const source = { roomId, mediaPath: base + '.flv', xmlPath: base + '.xml' };
  for (const suffix of ['.speaker.srt', '.srt']) {
    if (check(gate, { ...source, srtPath: base + suffix }).allowed) return event.campaignId;
  }
  return undefined;
}
