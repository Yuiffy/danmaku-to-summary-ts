/** Explicit opt-in for recording-level features. Clip campaigns alone never enable replies. */
export interface RecordingEvent {
  campaignId: string;
  enabled: boolean;
  roomIds: string[];
  speakerReferenceManifest?: string;
  excludedSpeakerRoomIds?: string[];
  enableGoodnight?: boolean;
  keepVideoUntil?: string;
}

interface EventCampaign {
  id: string;
  enabled: boolean;
  startsAt: string;
  endsAt: string;
  processUntil?: string;
  roomIds: string[];
  requiredGames?: string[];
  gameAliases?: Record<string, string>;
}

interface EventConfig {
  recordingEvents?: RecordingEvent[];
  ownStreamClips?: { campaigns?: EventCampaign[] };
}

export interface EventWindow extends RecordingEvent {
  campaign: EventCampaign;
  start: number;
  end: number;
  processEnd: number;
}

const timestamp = (value?: string) => value && /(?:Z|[+-]\d\d:\d\d)$/u.test(value) ? Date.parse(value) : NaN;

export function recordingEventWindows(config: EventConfig): EventWindow[] {
  const result: EventWindow[] = [];
  if (!Array.isArray(config.recordingEvents) || !Array.isArray(config.ownStreamClips?.campaigns)) return result;
  for (const event of config.recordingEvents) {
    if (event?.enabled !== true || !event.campaignId || !Array.isArray(event.roomIds)) continue;
    const campaigns = config.ownStreamClips.campaigns.filter(row => row?.id === event.campaignId && row.enabled === true);
    if (campaigns.length !== 1) continue;
    const campaign = campaigns[0];
    const start = timestamp(campaign.startsAt), end = timestamp(campaign.endsAt);
    const processEnd = timestamp(campaign.processUntil ?? campaign.endsAt);
    if (!(start < end && end <= processEnd)) continue;
    result.push({ ...event, campaign, start, end, processEnd });
  }
  return result;
}

/** DDTV media, merged files, subtitles and generated text share this Shanghai prefix. */
export function recordingEventFor(config: EventConfig, roomId: string | number, file: string,
  now = Date.now(), purpose: 'processing' | 'retention' = 'processing'): EventWindow | undefined {
  if (!config.recordingEvents?.length || !file) return undefined;
  const name = file.split(/[\\/]/u).pop() || '';
  const match = /^录制-(\d+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-\d+-/u.exec(name);
  if (!match || match[1] !== String(roomId)) return undefined;
  const [, room, year, month, day, hour, minute, second] = match;
  const local = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const time = Date.parse(local + '+08:00');
  if (!Number.isFinite(time) || time > now || new Date(time + 28_800_000).toISOString().slice(0, 19) !== local) return undefined;
  const matches = recordingEventWindows(config).filter(event => event.roomIds.includes(room)
    && time >= event.start && time < event.end
    && now < (purpose === 'retention' ? timestamp(event.keepVideoUntil) : event.processEnd));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Both generation and delivery must be explicitly authorized for the same campaign and room. */
export function eventGoodnightGate(event: EventWindow | undefined, roomId: string | number) {
  const room = String(roomId);
  if (!event?.enableGoodnight || !event.roomIds.includes(room)
    || !event.campaign.roomIds?.includes(room) || !event.campaign.requiredGames?.length) return undefined;
  const { id, requiredGames, gameAliases } = event.campaign;
  return { enabled: true, campaignContentGate: { id, requiredGames, gameAliases } };
}
