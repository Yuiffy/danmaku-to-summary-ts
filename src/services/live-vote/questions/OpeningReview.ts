import type { BrowseResult } from './RecordingBrowser';
import type { ReadOpenings } from './RecordingOpenings';

/** Keep directory pagination separate from subtitle cursors and final citation limits. */
export class OpeningReview {
  private next?: ReadOpenings;
  private readonly entries = new Map<string, { endSeconds: number; offset: number; ids: string[] }>();
  private readonly aggregated = new Set<string>();
  private readonly weak = new Set<string>();
  private readonly continued = new Set<string>();
  private checkedWeak = false;

  observe(page: BrowseResult, input?: ReadOpenings): void {
    if (input) {
      this.next = page.nextOffset !== null && page.nextOffset > input.offset ?
        { ...input, offset: page.nextOffset, limit: 8, cuesPerRecording: 48 } : undefined;
    }
    for (const entry of page.recordings) {
      const prior = this.entries.get(entry.recordingId);
      if (!input && !prior) continue;
      for (const hit of entry.preview) if (hit.audio?.weakIsolated) this.weak.add(hit.evidenceId);
      if (entry.nextCueOffset == null) this.entries.delete(entry.recordingId);
      else this.entries.set(entry.recordingId, { endSeconds: input?.endSeconds ?? prior!.endSeconds,
        offset: entry.nextCueOffset, ids: entry.preview.map(hit => hit.evidenceId) });
    }
  }

  calculated(ids: string[]): void {
    this.aggregated.clear();
    for (const id of ids) this.aggregated.add(id);
  }

  followUp(selected: string[]) {
    if (this.next) {
      const input = this.next;
      this.next = undefined;
      return { name: 'read_recording_openings' as const, arguments: input };
    }
    const pending = [...this.entries].filter(([id, entry]) => !this.continued.has(id) &&
      !entry.ids.some(key => !this.weak.has(key) && (selected.includes(key) || this.aggregated.has(key))));
    if (!pending.length) {
      const evidenceId = [...selected, ...this.aggregated].find(id => this.weak.has(id));
      if (!evidenceId || this.checkedWeak) return undefined;
      this.checkedWeak = true;
      return { name: 'read_context' as const, arguments: { evidenceId } };
    }
    const { offset, endSeconds } = pending[0][1];
    const recordingIds = pending.filter(([, entry]) => entry.offset === offset && entry.endSeconds === endSeconds)
      .slice(0, 8).map(([id]) => id);
    for (const id of recordingIds) this.continued.add(id);
    return { name: 'read_recordings' as const, arguments: { recordingIds, startSeconds: 0, endSeconds, offset,
      limitPerRecording: Math.min(80, Math.floor(384 / recordingIds.length)) } };
  }
}
