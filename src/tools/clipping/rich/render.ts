import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { renderFilterGraph } from '../../../scripts/clipping/creativeRender';
import type { Script, Compiled } from './scenes';
import type { Catalog } from './assets';
import { round, put } from './files';

const { runFfmpeg } = require('../../../scripts/clipping/media_runtime');
const { buildSubtitleBurnVideoArgs, isNvencSubtitleEncoder } = require('../../../scripts/clipping/subtitle_encoding');
const { buildCreativeParts } = require('../../../scripts/clipping/creative_plan');
const { analyzeCreativeAudio } = require('../../../scripts/clipping/creative_audio_audit');

type MediaSettings = {
  ffmpegPath?: string;
  ffmpegTimeoutMs?: number;
  subtitleVideoCq?: number;
  subtitleVideoCrf?: number;
};
type Args = { video: string; audio: string; separateMix: boolean };

// Use the checked numeric lenses. Keep a single full-frame camera over short safe gaps;
// a return to a plain shot or an inset always ends the preceding lens.
export function cameraTrack(script: Script, fps: number, duration: number) {
  const tracks = script.shots.flatMap((s, i) => {
    if (!s.camera) return [];
    const next = script.shots[i + 1];
    const lens = script.cameras![s.camera];
    const from = Math.ceil(s.start * fps - 1e-6);
    const end = s.hold ? (next?.start ?? duration) : s.end;
    if (round(end - s.end) > 1) throw Error('机位延续不能超过 1 秒');
    const until = Math.ceil(end * fps - 1e-6);
    const push = lens.push ? Math.round(lens.push * fps) : 0;
    return [{ from, until, push, scale: lens.scale, x: lens.center[0], y: lens.center[1] }];
  });
  if (!tracks.length) return '';
  const expression = (field: 'scale' | 'x' | 'y') =>
    tracks.reduce(
      (out, lens) => {
        const at = 'between(in,' + lens.from + ',' + (lens.until - 1) + ')';
        const ease =
          field === 'scale' && lens.push ? '-.08*pow(max(0,1-(in-' + lens.from + ')/' + lens.push + '),3)' : '';
        return out + '+' + at + '*(' + lens[field] + '-' + (field === 'scale' ? 1 : 0.5) + ease + ')';
      },
      field === 'scale' ? '1' : '.5'
    );
  return (
    "zoompan=z='" +
    expression('scale') +
    "':x='iw*(" +
    expression('x') +
    ")-iw/zoom/2':y='ih*(" +
    expression('y') +
    ")-ih/zoom/2':d=1:s=1920x1080:fps=" +
    fps +
    ',setsar=1'
  );
}

function graphs(compiled: Compiled, script: Script, fps: number, subtitles: string, graphics: string) {
  // The staging plate already contains the cuts and the short seam fades.
  const camera = cameraTrack(script, fps, compiled.map.timeline.duration);
  const plain = {
    ...compiled.plan,
    timeline: undefined,
    effects: compiled.plan.effects.map((e: object) => ({ ...e, zoom: undefined }))
  };
  const result: Args = buildCreativeParts(
    plain,
    { width: 1920, height: 1080, frameRate: fps },
    0,
    plain.duration,
    subtitles,
    graphics,
    compiled.inputs.bindings
  );
  if (camera) {
    const prefix = '[0:v:0]';
    if (!result.video.startsWith(prefix)) throw Error('渲染器输入契约变化，检查推镜绑定');
    result.video = prefix + camera + ',' + result.video.slice(prefix.length);
  }
  return result;
}

export async function renderMedia(
  script: Script,
  c: Compiled,
  assets: Catalog,
  files: {
    stage: string;
    plate: string;
    master: string;
    phone: string;
    subtitles: string;
    graphics: string;
  },
  settings: MediaSettings,
  threads: number,
  fps: number
) {
  const { stage, plate, master, phone } = files;
  const opts = {
    ffmpegPath: settings.ffmpegPath || 'ffmpeg',
    threads,
    timeoutMs: settings.ffmpegTimeoutMs || 1200000
  };
  const quality = {
    ...settings,
    subtitleVideoCq: Math.min(17, settings.subtitleVideoCq ?? 17),
    subtitleVideoCrf: Math.min(17, settings.subtitleVideoCrf ?? 17)
  };
  const parts = graphs(c, script, fps, files.subtitles, files.graphics);
  async function encode(cpu: boolean) {
    const enc = buildSubtitleBurnVideoArgs(quality, { forceCpu: cpu });
    const encoding = [...enc, '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', String(fps)];
    const seconds = String(c.map.timeline.duration);
    await renderFilterGraph(
      runFfmpeg,
      ['-threads', String(threads)],
      plate,
      c.inputs.args,
      parts,
      [...encoding, '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-t', seconds],
      master,
      opts
    );
    await runFfmpeg(
      [
        '-y',
        '-i',
        master,
        '-vf',
        'scale=1280:720:flags=lanczos',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        ...encoding,
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        phone
      ],
      opts
    );
    return enc[1];
  }
  let encoder: string, fallback: string | undefined;
  try {
    encoder = await encode(false);
  } catch (error) {
    if (!isNvencSubtitleEncoder(settings)) throw error;
    fallback = (error as Error).message.slice(-380);
    encoder = await encode(true);
  }
  const pcm = async (file: string, name: string) => {
    const output = join(stage, name + '.f32');
    await runFfmpeg(
      ['-n', '-xerror', '-i', file, '-map', '0:a:0', '-ac', '2', '-ar', '16000', '-f', 'f32le', output],
      opts
    );
    return readFileSync(output);
  };
  const audioQa = analyzeCreativeAudio(await pcm(plate, 'original'), await pcm(master, 'rendered'), c.plan, assets);
  put(stage, 'sound-check.json', audioQa);
  if (audioQa.status !== 'passed' || audioQa.issues.length) {
    const weak = audioQa.effects.filter(
      (s: { addedRms: number; relativeDb: number }) => s.addedRms < 0.006 || s.relativeDb < -11
    );
    throw Error(
      '声音质检 ' +
        audioQa.issues.join(',') +
        ' ' +
        JSON.stringify(weak).slice(0, 400) +
        ' 详见 ' +
        join(stage, 'sound-check.json')
    );
  }
  return { encoder, fallback, threads, fps, audioQa };
}
