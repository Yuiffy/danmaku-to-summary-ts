const hour = 3600000;
export interface QQResetNotice {
  checked: number;
  scheduled?: number;
  latest?: number;
}
type Entry = { status?: string; reset_type?: string; announced_at?: string; scheduled_for?: string;
  source?: { author?: string; url?: string } };

/** Only explicit notices, never the site's predictions, translations or community votes. */
export function qqResetNotice(body: unknown, now: number): QQResetNotice {
  const { data, meta } = body as { data?: { scheduled_reset?: Entry | null; latest_reset?: Entry | null };
    meta?: { generated_at?: string } };
  const checked = Date.parse(meta?.generated_at || '');
  if (!data || !('scheduled_reset' in data) || !Number.isFinite(checked) || checked > now + 60000 ||
      now - checked >= hour) throw new Error('Invalid reset feed');
  const trusted = (entry: Entry) => entry.source?.author === 'thsottiaux' &&
    /^https:\/\/x\.com\/thsottiaux\/status\/\d+$/u.test(entry.source.url || '');
  const last = data.latest_reset;
  const latest = last && last.status === 'executed' && trusted(last) ? Date.parse(last.announced_at || '') : NaN;
  const notice: QQResetNotice = { checked, ...(latest > 0 && latest <= checked ? { latest } : {}) };
  const next = data.scheduled_reset;
  if (!next || next.status !== 'scheduled' || next.reset_type !== 'regular' || !trusted(next)) return notice;
  const announced = Date.parse(next.announced_at || '');
  const scheduled = Date.parse(next.scheduled_for || '');
  if (announced > (notice.latest || 0) && announced <= checked && scheduled > now && scheduled - announced <= 7 * 24 * hour) {
    notice.scheduled = scheduled;
  }
  return notice;
}

export function qqResetStatus(now: number, notice?: QQResetNotice) {
  const fresh = !!notice && now - notice.checked < hour && now >= notice.checked - 60000;
  const scheduled = fresh && notice?.scheduled && notice.scheduled > now ? notice.scheduled : undefined;
  return { fresh, scheduled, doubled: !!scheduled && scheduled - now <= 24 * hour };
}
