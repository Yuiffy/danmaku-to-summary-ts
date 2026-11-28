import * as fs from 'fs';
import { lyricDigest, SongEvent, SongRow } from './songIdentity';

type Data = Record<string, any>;

export function songLyricWindow(event: SongEvent): SongEvent {
  return { ...event, start: Math.max(0, event.start - 30), end: event.end };
}

export function independentSongLyrics(event: Data, source: Data) {
  const verification = event.verification?.previousVerification || event.verification;
  const bundle = verification?.localAudioEvidence;
  if (verification?.method !== 'independent_local_asr' || !bundle || !source?.mediaPath) return null;
  const original = fs.readFileSync(bundle.resultPath, 'utf8');
  const decoded = JSON.parse(original);
  if (lyricDigest(original) !== bundle.sha256 || decoded.method !== 'independent_local_asr'
    || ['mediaPath', 'mediaBytes', 'mediaMtimeNs'].some(key => decoded.source?.[key] !== source[key])
    || JSON.stringify(decoded.audio) !== JSON.stringify(bundle.audio)) throw new Error('Independent song lyrics differ from the original audio packet');
  const rows: SongRow[] = [];
  const window = songLyricWindow(event as SongEvent);
  for (const audio of decoded.audio) for (const line of audio.transcript) {
    const start = audio.start + line.start, end = audio.start + line.end;
    if (start >= window.start && end <= window.end && end > start && typeof line.text === 'string' && line.text.trim()) {
      rows.push({ index: rows.length + 1, start, end, text: line.text });
    }
  }
  return { rows, window, audio: { resultPath: bundle.resultPath, sha256: bundle.sha256 } };
}

export function hasInSongLyric(event: SongEvent, segments: SongRow[]): boolean {
  return segments.some(row => row.start >= event.start && row.end <= event.end);
}
