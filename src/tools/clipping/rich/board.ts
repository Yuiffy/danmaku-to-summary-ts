import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { digest, hash, mediaTask, put, read } from './files';
import { frameList, timeline } from './timeline';
import type { Script } from './scenes';
import type { openTask } from './packet';

type Task = Awaited<ReturnType<typeof openTask>>;

function request(task: Task, script: Script) {
  const map = timeline(task.e, script);
  const frames = frameList(map, script.shots);
  for (const [i, s] of script.shots.entries()) {
    if (!s.hold) continue;
    const until = script.shots[i + 1]?.start ?? map.timeline.duration;
    if (!s.camera || until - s.end > 1.0001) throw Error('仅可明确延续已确认的机位，最多 1 秒');
    for (const [j, t] of [s.end, (s.end + until) / 2, until - 0.02].entries()) {
      if (t < s.end || t >= until) continue;
      const span = map.spans.find((r) => r.at <= t && r.until > t)!;
      frames.push({ id: 'M' + (i + 1) + 'H' + j, at: t, source: span.start + t - span.at });
    }
  }
  frames.sort((a, b) => a.at - b.at);
  return { version: 1, stamp: task.stamp, keep: script.keep, frames };
}

function sheets(dir: string, count: number) {
  return Array.from({ length: Math.ceil(count / 18) }, (_, i) => {
    const name = 'source-' + (i + 1) + '.jpg';
    return { name, sha256: digest(join(dir, name)) };
  });
}

export function inspectFrames(task: Task, script: Script, dir: string) {
  const input = request(task, script);
  const decoded = mediaTask('frames', { frames: input.frames, media: task.e.source.mediaPath, dir });
  const proof = { input, decoded, sheets: sheets(dir, input.frames.length) };
  put(dir, 'frames.json', proof);
  return {
    dir,
    sheets: proof.sheets.map((s) => s.name),
    frames: decoded.length,
    receipt: hash(proof).slice(0, 16),
    review: '逐张看原图，确认构图和裁切安全后才传 --seen。',
    uploadAuthorized: false
  };
}

export function confirmFrames(task: Task, script: Script, dir: string, seen: string) {
  const input = request(task, script);
  const proof = read(join(dir, 'frames.json'));
  const error = '先检查本版时间轴对应的三帧图，再用 --seen 确认。修改留段、分镜时间或来源需要重新取帧';
  assert(hash(proof).slice(0, 16) === seen && hash(proof.input) === hash(input), error);
  assert(hash(sheets(dir, input.frames.length)) === hash(proof.sheets), error);
  assert(
    proof.decoded.length === input.frames.length &&
      input.frames.every((f, i) => {
        const r = proof.decoded[i];
        return (
          r.id === f.id &&
          r.at === f.at &&
          r.source === f.source &&
          Number.isFinite(r.pts) &&
          Math.abs(r.pts - f.source) <= 0.101
        );
      }),
    error
  );
  return proof;
}
