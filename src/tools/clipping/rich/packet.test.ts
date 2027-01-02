import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { command, options } from './cli';
import { Evidence, prepare, openTask, selectTickets, PacketIO } from './packet';
import { frameList, project, timeline } from './timeline';
import { hash, put, root, digest } from './files';
import { confirmFrames } from './board';
import { verifySums } from './audit';

const key = 'a'.repeat(36);
const file = path.join(root, 'temp', 'rich-test-' + randomUUID());
afterEach(() => fs.rmSync(file, { recursive: true, force: true }));
function inputs() {
  const e = {
    clipId: 7,
    uploadAuthorized: false,
    title: '故事',
    source: { mediaPath: 'test.mp4' },
    sourceWindow: { start: 40.125, end: 50.125 },
    baseline: { mediaPath: 'test.mp4', kind: 'source_window' },
    speech: [
      { id: 'S1', start: 0, end: 2, text: '修订后的字' },
      { id: 'S2', start: 5, end: 6, text: '回应' }
    ],
    context: [
      { id: 'R1', start: 39, end: 40, text: '提问' },
      { id: 'R2', start: 40.125, end: 42.125, text: '原始误识别' },
      { id: 'R3', start: 50, end: 51, text: '待核对跨界' }
    ],
    audience: [{ id: 'D1', time: 40.125, text: 'a\tb\n--complete' }],
    nearby: [{ id: 'SC7', time: 52, text: '补充' }]
  } as Evidence;
  const mark = { id: 7, ready: true, key, sourceWindow: e.sourceWindow, note: '保留对话' };
  const io: PacketIO = { evidence: jest.fn(async () => e), mark: jest.fn(async () => mark) };
  return { e, mark, io };
}

test('read-only CLI refuses implicit selection, duplicate arguments, publish flags and partial snapshots', async () => {
  expect(options(['prepare', '--id', '7', '--out', 'a']).v.id).toBe('7');
  for (const args of [
    ['prepare', '--out', 't'],
    ['prepare', '--id', '7', '--snapshot', 's', '--out', 'u'],
    ['open', '--task', 'A', '--task', 'B'],
    ['open', '--task', 'A', '--apply'],
    ['enqueue'],
    ['render', '--out', 'x']
  ]) {
    await expect(command(args)).rejects.toThrow();
  }
  const row = { id: 7, key, ready: true };
  for (const snapshot of [
    { total: 2, items: [row] },
    { total: 2, items: [row, row] },
    { total: 1, items: [{ id: 7, ready: true }] }
  ]) {
    expect(() => selectTickets({ ...snapshot, uploadAuthorized: false })).toThrow();
  }
  expect(selectTickets({ items: [row, { id: 6, ready: false }], total: 2, uploadAuthorized: false }, [7, 8])).toEqual(
    [row]
  );
});

test('expand one verified context without changing the original window, recheck on every open', async () => {
  const { io, e } = inputs();
  const padding = { before: 180, after: 90 };
  for (const args of [
    ['--snapshot', 'marks.json', '--before', '90'],
    ['--id', '7', '--before', '29'],
    ['--id', '7', '--after', '-5'],
    ['--id', '7', '--after', '60.5']
  ]) {
    await expect(command(['prepare', ...args, '--out', file])).rejects.toThrow();
  }
  expect(fs.existsSync(file)).toBe(false);
  const row = { id: 7, ready: true, key, padding };
  expect(selectTickets({ items: [row], total: 1, uploadAuthorized: false })[0].padding).toBeUndefined();
  await prepare([row], file, io);
  const task = path.join(file, '7');
  const reopened = await openTask(task, io);
  expect(io.evidence).toHaveBeenLastCalledWith(7, padding);
  expect(reopened.summary).toMatchObject({ window: e.sourceWindow, padding });
  const cut = { clipId: 7, keep: [[1, 3], [41, 42], [130, 131]] as [number, number][] };
  expect(() => timeline(e, cut)).toThrow('取证范围');
  expect(timeline(reopened.e, cut).spans).toHaveLength(3);
  expect(() => timeline(reopened.e, { clipId: 7, keep: [[1, 3]] })).toThrow('原题材');
  expect(() => timeline(reopened.e, { clipId: 7, keep: [[41, 42], [140, 141]] })).toThrow('取证范围');
  const packet = path.join(task, 'packet.json');
  const edited = JSON.parse(fs.readFileSync(packet, 'utf8'));
  edited.padding.before++;
  fs.writeFileSync(packet, JSON.stringify(edited));
  await expect(openTask(task, io)).rejects.toThrow('发生变化');
});

test('batch isolates unavailable clips, re-opens the original mark, and never overwrites a packet', async () => {
  const { io, mark, e } = inputs();
  const out = await prepare(
    [
      { id: 2, ready: false, reason: '不可用' },
      { id: 8, key },
      { id: 7, key }
    ],
    file,
    io
  );
  expect(out).toMatchObject({ total: 3, ready: 1, uploadAuthorized: false });
  expect(io.evidence).toHaveBeenCalledTimes(1);
  const task = path.join(file, '7');
  const read = (n: string) => fs.readFileSync(path.join(task, n), 'utf8');
  expect(read('speech.tsv')).toContain('S1\t40.125\t42.125\t"修订后的字"');
  expect(read('speech.tsv')).not.toContain('原始误识别');
  expect(read('chat.tsv')).toContain('SC7\t52\t"补充"\t片外');
  expect(read('chat.tsv')).toContain('a\\tb\\n--complete');
  expect(read('task.md')).not.toContain('--complete');
  expect((await openTask(task, io)).summary.note).toBe(mark.note);
  expect(io.mark).toHaveBeenLastCalledWith(7, key);
  await expect(prepare([{ id: 7 }], file, io)).rejects.toThrow();
  mark.key = 'b'.repeat(36);
  await expect(openTask(task, io)).rejects.toThrow('标记');
  mark.key = key;
  e.speech[0].text = '换了版本';
  await expect(openTask(task, io)).rejects.toThrow('发生变化');
  fs.appendFileSync(path.join(task, 'chat.tsv'), '伪造');
  await expect(openTask(task, io)).rejects.toThrow('任务包');
});
test('ordinary clip can be explicitly selected without consuming marks or touching unrelated paths', async () => {
  const { io, e } = inputs();
  Object.assign(e.baseline, { kind: 'ordinary' });
  await prepare([{ id: 7 }], file, io);
  expect((await openTask(path.join(file, '7'), io)).summary.kind).toBe('ordinary');
  expect(io.mark).not.toHaveBeenCalled();
  await expect(prepare([{ id: 7 }], path.join(root, 'docs', 'escape'), io)).rejects.toThrow('指定目录');
});

test('retains corrected lines only, maps millisecond clocks and flags cross-boundary speech', () => {
  const { e } = inputs();
  const cut = {
    clipId: 7,
    keep: [
      [39, 41],
      [45.125, 46.125]
    ] as [number, number][]
  };
  const m = timeline(e, cut);
  expect(project(e, m)).toMatchObject({
    duration: 3,
    cues: [
      [0, 1, '提问'],
      [1.125, 2, '修订后的字'],
      [2, 3, '回应']
    ],
    checkBoundaries: ['R3', 'S1']
  });
  expect(frameList(m, [{ start: 1.5, end: 2.5, reason: '回应' }])[1]).toMatchObject({ at: 2, source: 45.125 });
  expect(m.timeline.keep).toEqual([
    { start: 0, end: 2, speed: 1 },
    { start: 6.125, end: 7.125, speed: 1 }
  ]);
  for (const keep of [
    [],
    [[0, 1]],
    [[39, 40]],
    [[42, 42.1]],
    [[40.1234, 42]],
    [
      [40, 42],
      [41, 44]
    ],
    [[41, 111]]
  ]) {
    expect(() => timeline(e, { clipId: 7, keep: keep as [number, number][] })).toThrow();
  }
  expect(() => timeline(e, { ...cut, clipId: 9 })).toThrow();
});

test('frame review is bound to the exact selection, timing, source, and pixels', async () => {
  const { io } = inputs();
  await prepare([{ id: 7 }], file, io);
  const task = await openTask(path.join(file, '7'), io);
  const script = {
    version: 1,
    clipId: 7,
    keep: [[40, 42]],
    shots: [{ start: 0.1, end: 1, reason: '词' }]
  } as Parameters<typeof confirmFrames>[1];
  const frames = frameList(timeline(task.e, script), script.shots);
  const name = 'source-1.jpg';
  put(file, name, 'sheet');
  const proof = {
    input: { version: 1, stamp: task.stamp, keep: script.keep, frames },
    decoded: frames.map((f) => ({ ...f, pts: f.source })),
    sheets: [{ name, sha256: digest(path.join(file, name)) }]
  };
  const seen = hash(proof).slice(0, 16);
  put(file, 'frames.json', proof);
  expect(confirmFrames(task, script, file, seen)).toEqual(proof);
  expect(() => confirmFrames(task, script, file, 'unseen')).toThrow();
  expect(() => confirmFrames(task, { ...script, keep: [[41, 43]] }, file, seen)).toThrow();
  fs.appendFileSync(path.join(file, name), 'X');
  expect(() => confirmFrames(task, script, file, seen)).toThrow();
});

test('archived checksum validation rejects a changed file, traversal, and duplicate paths', () => {
  fs.mkdirSync(file, { recursive: true });
  put(file, 'a.srt', '字幕');
  const sum = digest(path.join(file, 'a.srt'));
  const write = (s: string) => fs.writeFileSync(path.join(file, 'SHA256SUMS.txt'), s);
  write(sum + '  a.srt\n');
  expect(verifySums(file).size).toBe(1);
  for (const entry of ['../external', 'a.srt\n' + sum + '  a.srt', 'missing']) {
    write(sum + '  ' + entry);
    expect(() => verifySums(file)).toThrow();
  }
  write(sum + '  a.srt');
  fs.appendFileSync(path.join(file, 'a.srt'), 'x');
  expect(() => verifySums(file)).toThrow();
});
