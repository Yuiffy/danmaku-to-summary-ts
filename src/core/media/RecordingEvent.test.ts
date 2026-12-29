import { recordingEventFor, recordingEventWindows, eventGoodnightGate } from './RecordingEvent';

const campaign = { id: 'game', enabled: true, roomIds: ['2'], requiredGames: ['Game'],
  startsAt: '2026-10-03T00:00:00+08:00', endsAt: '2026-10-04T06:00:00+08:00',
  processUntil: '2026-10-05T06:00:00+08:00' };
const event = { campaignId: 'game', enabled: true, roomIds: ['1', '2'], enableGoodnight: true,
  keepVideoUntil: '2026-10-11T06:00:00+08:00' };
const config = { recordingEvents: [event], ownStreamClips: { campaigns: [campaign] } };
const now = Date.parse(campaign.endsAt) + 1;

test.each([
  ['录制-2-20261003-000000-001-early.flv', true],
  ['D:\\d\\录制-2-20261004-055959-002-title_merged.speaker_晚安回复.md', true],
  ['录制-2-20261002-235959-999-early.flv', false],
  ['录制-2-20261004-060000-000-late.flv', false],
  ['录制-2-20261003-240000-000-invalid.flv', false],
  ['录制-3-20261003-203010-000-wrong.flv', false],
  ['D:/录制-2-20261003-203010-000-other/unknown.flv', false]
])('binds room, date and file name: %s', (file, expected) => {
  expect(Boolean(recordingEventFor(config, '2', file, now))).toBe(expected);
});

test('retention can outlast processing, without re-enabling a reply or processing future recordings', () => {
  const file = '录制-2-20261003-204000-001-game.flv';
  const after = Date.parse(campaign.processUntil);
  expect(recordingEventFor(config, 2, file, Date.parse(campaign.startsAt))).toBeUndefined();
  expect(recordingEventFor(config, 2, file, after)).toBeUndefined();
  expect(recordingEventFor(config, 2, file, after, 'retention')).toBeDefined();
  expect(recordingEventFor(config, 2, file, Date.parse(event.keepVideoUntil), 'retention')).toBeUndefined();
});

test('event, campaign and per-room gates are all required, ambiguous or malformed entries fail closed', () => {
  const [window] = recordingEventWindows(config);
  expect(eventGoodnightGate(window, '2')?.campaignContentGate.id).toBe('game');
  expect(eventGoodnightGate(window, '1')).toBeUndefined();
  expect(eventGoodnightGate({ ...window, enableGoodnight: false }, '2')).toBeUndefined();
  expect(eventGoodnightGate({ ...window, campaign: { ...campaign, requiredGames: [] } }, '2')).toBeUndefined();
  expect(recordingEventWindows({ ownStreamClips: config.ownStreamClips })).toEqual([]);
  for (const campaigns of [[{ ...campaign, enabled: false }], [campaign, campaign],
    [{ ...campaign, endsAt: '2026-10-04T06:00:00' }], [{ ...campaign, processUntil: campaign.startsAt }]]) {
    expect(recordingEventWindows({ ...config, ownStreamClips: { campaigns } })).toEqual([]);
  }
});
