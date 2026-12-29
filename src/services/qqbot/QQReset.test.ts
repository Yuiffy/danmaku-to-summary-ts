import { qqResetNotice, qqResetStatus } from './QQReset';
import { qqImageLimits, qqImageQuota } from './QQImagePolicy';
import { qqMediaQuota } from './QQMediaQuota';

const now = Date.parse('2026-10-01T08:00:00Z'), hour = 3600000;
const iso = (offset: number) => new Date(now + offset * hour).toISOString();
const scheduled = { status: 'scheduled', reset_type: 'regular', announced_at: iso(-2), scheduled_for: iso(24),
  source: { author: 'thsottiaux', url: 'https://x.com/thsottiaux/status/123' } };
const feed = { meta: { generated_at: iso(0) }, data: { scheduled_reset: scheduled } };
const images = { enabled: true, model: 'fixture', quality: 'low' as const, timeoutMs: 1000,
  userDailyLimit: 8, dailyLimit: 150, autoResetBonus: true, resetNotice: qqResetNotice(feed, now) };

test('scheduled double limits share the ledger and do not change operator or global caps', () => {
  expect(qqImageLimits(now - 1, images).userDailyLimit).toBe(8);
  expect(qqImageLimits(now, images)).toEqual({ userDailyLimit: 16, userWindowImages: 8 });
  expect(qqImageLimits(now, images, true).userDailyLimit).toBe(75);
  expect(qqImageQuota(now, images, { images: 8, imageStarts: Array(4).fill(now) }, {})).toBeUndefined();
  expect(qqImageQuota(now, images, { images: 16 }, {})?.reason).toBe('user_daily');
  expect(qqImageQuota(now, images, { imageStarts: Array(8).fill(now) }, {})?.reason).toBe('user_window');
  expect(qqImageQuota(now, images, {}, { images: 150 })?.reason).toBe('global_daily');
  expect(qqImageLimits(now + hour, images).userDailyLimit).toBe(8);
  expect(qqResetStatus(now, { checked: now, scheduled: now }).doubled).toBe(false);
});

test('withdrawn, untrusted or already executed notices do not grant extra attempts', () => {
  for (const data of [{ scheduled_reset: null }, { scheduled_reset: { ...scheduled, source: {} } },
    { scheduled_reset: scheduled, latest_reset: { ...scheduled, status: 'executed', announced_at: iso(-1) } }]) {
    expect(qqResetNotice({ ...feed, data }, now).scheduled).toBeUndefined();
  }
  expect(() => qqResetNotice(feed, now + hour)).toThrow();
});

test('policy and personal tools share effective limits regardless of phrasing', async () => {
  const ask = (query: 'policy' | 'self', at = now) => qqMediaQuota({ scope: 'group', targetId: 'g', msgId: 'm', user: 'u',
    key: 'q', text: '今天额度如何', createdAt: at }, { images }, { users: {} }, undefined, at, new AbortController().signal, query);
  const reply = await ask('policy');
  expect(reply).toContain('每天16次，滚动5小时8次');
  expect(reply).toContain('预计 10-02 16:00');
  expect(await ask('self')).toContain('今日 16/16，近5小时 8/8');
  expect(await ask('policy', now + hour)).toContain('暂时无法获取');
});
