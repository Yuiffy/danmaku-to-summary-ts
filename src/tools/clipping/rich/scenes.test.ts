import { compile, Script } from './scenes';
import { cameraTrack } from './render';
import { checkStory } from './audit';
import { Asset, rank } from './assets';
import { Evidence } from './packet';

const e = {
  clipId: 5,
  sourceWindow: { start: 60, end: 70 },
  source: { mediaPath: 'original.mp4' },
  audience: [{ id: 'D5', time: 67, text: '真的？' }],
  nearby: [{ id: 'SC2', time: 71, text: '好耶' }]
} as unknown as Evidence;
function script(): Script {
  return {
    version: 1,
    clipId: 5,
    keep: [
      [60, 62],
      [65, 68]
    ],
    cues: [
      [0.15, 1.7, '先问'],
      [2.12, 3.84, '再答']
    ],
    cameras: {
      close: { center: [0.4, 0.5], box: [0.46, 0.36, 0.16, 0.26], scale: 1.55, push: 0.22, safeToCrop: true }
    },
    shots: [
      { start: 0.1, end: 1.75, camera: 'close', hold: true, reason: '弹幕接梗', quote: { id: 'D5' } },
      {
        start: 2.2,
        end: 4.3,
        camera: 'close',
        reason: '重音回扣',
        sound: { id: 'pop', offsetSeconds: 0.32, levelDb: -7 }
      }
    ],
    copy: { title: '标题', description: '介绍', coverText: '封面', tags: ['直播切片'] }
  };
}

test('maps director choices to the real preflight, large caption, coordinated sounds and full-frame lens', () => {
  const s = script(),
    c = compile(e, s, {}, {}),
    graph = cameraTrack(s, 60, 5);
  expect(c.story).toMatchObject({ bubbles: 1, bubblePops: 1, sounds: 2, uploadAuthorized: false });
  expect(c.story.shots[0]).toMatchObject({ quote: '真的？', soundAt: 0.1, framing: 'fill' });
  expect(c.story.shots[1].soundAt).toBe(2.52);
  expect(c.graphics).toContain('真的？');
  expect(c.wrappedQuotes).toEqual([]);
  expect(c.subtitles).toContain('&H006668F4');
  expect(c.srt).toContain('00:00:02,120');
  expect(c.plan.timeline.duration).toBe(5);
  expect(graph).toContain('between(in,6,131)');
  expect(graph).toContain('pow(max(0,1-');
  expect(graph).not.toContain('弹幕');
  delete s.shots[0].hold;
  expect(cameraTrack(s, 60, 5)).toContain('between(in,6,104)');
  const sounds = [
    { id: 'bubble_pop', start: 0.1, end: 0.4, addedRms: 0.01 },
    { id: 'pop', start: 2.52, end: 2.64, addedRms: 0.01 }
  ];
  expect(() => checkStory(e, c.story, sounds)).not.toThrow();
  expect(() => checkStory(e, c.story, [])).toThrow();
  expect(() => checkStory(e, c.story, [{ ...sounds[0], start: 0.2 }, sounds[1]])).toThrow('音效');
  expect(() => checkStory({ ...e, audience: [] }, c.story, sounds)).toThrow('XML');
});

test('shows actual line breaks before rendering so a long reaction can move above the subject', () => {
  const text = '9.99999分，花洒还没给我修';
  const source = { ...e, audience: [{ ...e.audience[0], text }] };
  const s = script();
  const side = compile(source, s, {}, {});
  expect(side.wrappedQuotes).toHaveLength(1);
  const [{ moment, lines }] = side.wrappedQuotes;
  expect(moment).toBe('M1');
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.join('')).toBe(text);
  expect(side.graphics).toContain(lines.join('\\N'));
  s.shots[0].quote = { id: 'D5', side: 'center', y: 0.06, size: 0.95 };
  expect(compile(source, s, {}, {}).wrappedQuotes).toEqual([]);
});

test('SC outside the source window requires an explicit editorial link', () => {
  const s = script();
  s.shots[0].quote = { id: 'SC2' };
  expect(() => compile(e, s, {}, {})).toThrow();
  s.shots[0].quote.contextReason = '后续回应';
  const c = compile(e, s, {}, {});
  expect(c.quotes[0]).toMatchObject({ id: 'SC2', text: '好耶', contextReason: '后续回应' });
});

test.each<[string, (s: Script) => void]>([
  ['nonexistent quote', (s) => (s.shots[0].quote = { id: 'D155' })],
  ['rewritten quote', (s) => Object.assign(s.shots[0].quote!, { text: '编造' })],
  ['conflicting sound', (s) => (s.shots[0].sound = 'ding')],
  ['unconfirmed camera', (s) => Object.assign(s.cameras!.close, { safeToCrop: false })],
  ['missing lens', (s) => (s.shots[0].camera = 'oops')],
  ['occluded face', (s) => (s.shots[0].quote = { id: 'D5', side: 'right', y: 0.26 })],
  ['unavailable sticker', (s) => (s.shots[1].layers = [{ id: 'missing', at: [0.22, 0.4], size: [0.32, 0.5] }])],
  ['out of range caption', (s) => (s.cues[1][1] = 5.1)],
  ['overlapping caption', (s) => (s.cues[0][1] = 2.45)],
  ['injected ASS', (s) => (s.cues[1][2] = '{\\p1}')],
  ['invalid cue link', (s) => (s.shots[0].speechIds = ['S99'])],
  ['clip ID mismatch', (s) => (s.clipId = 1)],
  ['injected filter', (s) => (s.shots[0].filter = 'movie=path')],
  ['field typo', (s) => Object.assign(s.shots[1], { stikers: [] })]
])('rejects %s', (_, change) => {
  const s = script();
  change(s);
  expect(() => compile(e, s, {}, {})).toThrow();
});

test('local ranking uses valid active catalog rows only and never fabricates a fallback', () => {
  const rows = [
    { id: 'one', label: '一个', tags: ['真人手'] },
    { id: 'two', label: '真人手指向' },
    { id: 'oops', label: '真人手', disabled: true }
  ] as Asset[];
  expect(rank(rows, '真人手').map((r) => r.id)).toEqual(['one', 'two']);
  expect(rank(rows, '缺少')).toEqual([]);
});
