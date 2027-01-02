import * as path from 'node:path';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { config, digest, hash, inside, mediaTask, newFolder, put, read, root } from './files';
import { openTask } from './packet';
import { compile, Script, Compiled, requested } from './scenes';
import { confirmFrames } from './board';
import { loadSelection, Catalog } from './assets';
import { renderMedia } from './render';
import { measure, summary, checkCover, verifySums } from './audit';
import { prepareEditorialReview, checkEditorialTimeline } from '../prepareEditorialReview';

type Options = { task: string; script: string; frames: string; seen: string; manifest?: string };
export async function preparePlan(opts: Options) {
  const task = await openTask(opts.task);
  const script: Script = read(opts.script);
  const proof = confirmFrames(task, script, opts.frames, opts.seen);
  const assets = loadSelection(requested(script), opts.manifest);
  const compiled = compile(task.e, script, assets, config().ownStreamClips);
  return { task, script, proof, assets, compiled };
}
type Prepared = Awaited<ReturnType<typeof preparePlan>>;
export function checkPlan({ compiled: c, task }: Prepared) {
  return {
    clipId: task.e.clipId,
    duration: c.map.timeline.duration,
    kept: c.map.spans.length,
    cues: c.cues.length,
    shots: c.story.shots.length,
    bubbles: c.story.bubbles,
    wrappedQuotes: c.wrappedQuotes,
    pops: c.story.bubblePops,
    layers: c.story.shots.reduce((n, s) => n + s.layers.length, 0),
    sounds: c.story.sounds,
    uploadAuthorized: false
  };
}

function location(name: string, out: string, source: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/u.test(name)) throw Error('需要受管工作区名称');
  const cfg = config(),
    active = path.resolve(cfg.webhook.endpoints.mikufans.basePath);
  const roots = [
    active,
    ...(cfg.audio.storage.archiveTargetBasePath ? [path.resolve(cfg.audio.storage.archiveTargetBasePath)] : [])
  ];
  const base = roots.find((r) => inside(r, source));
  if (!base) throw Error('需要录播根目录内的原片');
  const managed = path.join(active, '_workspaces', name);
  const scratch = path.join(managed, 'scratch');
  const dest = path.resolve(out);
  const manual = path.join(active, path.relative(base, path.dirname(source)), 'manual_requested_clips');
  const parent = path.dirname(dest);
  if (path.relative(parent, manual) && path.relative(parent, managed))
    throw Error('新成片目录须直接位于 ' + manual + ' 或 ' + managed);
  const meta = read(path.join(managed, 'WORKSPACE.json'));
  if (
    meta.version !== 1 ||
    meta.status !== 'active' ||
    !fs.statSync(scratch).isDirectory() ||
    path.relative(scratch, fs.realpathSync.native(scratch)) ||
    !path.relative(scratch, dest)
  )
    throw Error('需要活动受管工作区');
  if (fs.existsSync(dest)) throw Error('成片目录已存在，请另取版本');
  return { dest, parent, scratch, cache: path.join(active, '_workspaces') };
}

// Independent directors share the same local GPU. Do not overlap expensive conformance passes.
async function reserve(base: string) {
  const lock = path.join(base, '.rich-render.lock');
  const until = Date.now() + 2 * 60 * 60 * 1000;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return () => {
        if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= until) throw Error('渲染互斥等待超时，检查占用进程 ' + lock);
      await delay(2500);
    }
  }
}

function validateCopy(script: Script) {
  const c = script.copy;
  if (
    !c ||
    ![c.title, c.description, c.coverText].every((s) => typeof s === 'string' && s.trim()) ||
    !Array.isArray(c.tags) ||
    !c.tags.length ||
    c.tags.some((s) => typeof s !== 'string' || !s.trim())
  ) {
    throw Error('请填写本条标题、简介、封面文字和标签');
  }
}

const copy = (from: string, to: string) => fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
function archiveAssets(dir: string, c: Compiled, assets: Catalog) {
  const sub = path.join(dir, '素材');
  fs.mkdirSync(sub);
  const rows = Object.keys(c.plan.assetDigests).map((id) => {
    const { filePath, ...a } = assets[id];
    const dest = path.join(sub, id + path.extname(filePath));
    copy(filePath, dest);
    if (digest(dest) !== a.sha256) throw Error('素材发生变化 ' + id);
    return { ...a, file: path.basename(dest) };
  });
  put(sub, 'credits.json', rows);
}

function seal(dir: string) {
  const lines: string[] = [];
  function walk(folder: string) {
    for (const f of fs.readdirSync(folder, { withFileTypes: true })) {
      const p = path.join(folder, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.isFile() && p !== path.join(dir, 'upload.json'))
        lines.push(digest(p) + '  ' + path.relative(dir, p).replace(/\\/gu, '/'));
      else if (!f.isFile()) throw Error('不支持的导出路径 ' + p);
    }
  }
  walk(dir);
  put(dir, 'SHA256SUMS.txt', lines.sort().join('\n') + '\n');
  return verifySums(dir).size;
}

type Delivery = Options & { out: string; cover: string; workspace: string; fps: number };
async function deliver(
  opts: Delivery,
  p: Prepared,
  paths: ReturnType<typeof location>,
  profile: { ffmpegThreads: number; mode: string },
  coverHash: string
) {
  const { task, compiled: c, assets, script, proof } = p;
  const { dest, parent, scratch } = paths;
  const e = task.e,
    { source } = e,
    { timeline, editorial, spans } = c.map;
  const stage = newFolder(path.join(scratch, 'render-' + randomUUID()), scratch);
  const files = {
    stage,
    plate: path.join(stage, 'plate.mkv'),
    master: path.join(stage, 'master.mp4'),
    phone: path.join(stage, 'phone.mp4'),
    subtitles: path.join(stage, 'main.ass'),
    graphics: path.join(stage, 'effects.ass')
  };
  put(stage, 'main.ass', c.subtitles);
  put(stage, 'effects.ass', c.graphics);
  const frames = mediaTask('conform', { spans, media: source.mediaPath, plate: files.plate, fps: opts.fps });
  const encoding = await renderMedia(
    script,
    c,
    assets,
    files,
    config().ownStreamClips,
    profile.ffmpegThreads,
    opts.fps
  );
  const sheet = path.join(stage, 'storyboard.jpg');
  const report = measure(e, c.map, c.story, files.master, files.phone, encoding.audioQa.effects, sheet);
  put(stage, 'audit.json', report);
  if (report.issues.length) throw Error('自动质检需核对 ' + report.issues.slice(0, 3).join(' / ') + ' ' + stage);
  if (
    (await openTask(opts.task)).stamp !== task.stamp ||
    hash(read(opts.script)) !== hash(script) ||
    digest(opts.cover) !== coverHash
  )
    throw Error('任务、导演稿或封面变化，请重新核对');
  location(opts.workspace, opts.out, source.mediaPath);
  const id = e.clipId,
    stem = String(id) + '-精切';
  const original = read(path.join(root, 'data/runtime/clip_upload_registry.json')).clips[id];
  const { streamerName, roomId, prefix, tid } = original;
  const room = { source: original.source, roomId, streamerName, prefix, tid, tags: script.copy.tags };
  const main = path.join(dest, stem + '.mp4'),
    phone = path.join(dest, stem + '-手机.mp4'),
    srt = path.join(dest, stem + '.srt');
  const project = path.join(dest, '剪辑工程'),
    cover = path.join(project, stem + '_cover.jpg'),
    edlPath = path.join(project, stem + '.edl.json');
  const edl = {
    source: source.mediaPath,
    sourceBytes: source.mediaBytes,
    sourceMtime: fs.statSync(source.mediaPath).mtimeMs,
    srtSha256: source.srtSha256,
    xmlSha256: source.xmlSha256,
    editorial,
    timeline,
    cover: script.copy.coverText
  };
  const verified = { ...report, ...frames, ...encoding, resourceMode: profile.mode, cueCount: c.cues.length };
  checkEditorialTimeline(edl, verified);
  newFolder(dest, parent);
  fs.mkdirSync(project);
  copy(files.master, main);
  copy(files.phone, phone);
  copy(opts.cover, cover);
  copy(sheet, path.join(dest, '分镜预览.jpg'));
  copy(path.join(stage, 'master-cuts.jpg'), path.join(project, '高清剪口.jpg'));
  if (digest(cover) !== coverHash || digest(main) !== digest(files.master) || digest(phone) !== digest(files.phone))
    throw Error('导出副本与质检版本不一致');
  put(dest, stem + '.srt', c.srt);
  put(dest, 'edit.json', {
    version: 2,
    ordinaryId: id,
    title: script.copy.title,
    creativePlan: c.plan,
    quotes: c.quotes,
    editorial,
    timeline
  });
  put(project, 'director.json', script);
  put(project, 'frames.json', proof);
  for (const f of proof.sheets) {
    const file = path.join(project, f.name);
    copy(path.join(opts.frames, f.name), file);
    if (digest(file) !== f.sha256) throw Error('原始分镜图已改变');
  }
  put(project, 'main.ass', c.subtitles);
  put(project, 'effects.ass', c.graphics);
  put(project, stem + '.edl.json', edl);
  archiveAssets(project, c, assets);
  const hashes = Object.fromEntries(
    [main, srt, cover, edlPath, phone, path.join(dest, 'edit.json')].map((f) => [path.basename(f), digest(f)])
  );
  put(project, stem + '.verification.json', { ...verified, hashes });
  const metadata = path.join(dest, 'upload.json');
  put(dest, 'upload.json', {
    mode: 'local_review',
    edlPath,
    roomId,
    streamerName,
    source: { mediaPath: source.mediaPath, srtPath: source.srtPath, xmlPath: source.xmlPath },
    output: { metadataPath: metadata, mediaPath: main, srtPath: srt, coverPath: cover, burnedSubtitles: true },
    copy: script.copy,
    upload: room,
    reviewIndex: 1
  });
  const count = seal(dest);
  prepareEditorialReview(metadata, false, true);
  return {
    clipId: id,
    master: main,
    phone,
    metadata,
    files: count,
    ...summary(report),
    encoder: encoding.encoder,
    fallback: encoding.fallback,
    preflight: 'checked'
  };
}

export async function render(opts: Delivery) {
  if (![30, 60].includes(opts.fps)) throw Error('请选择 30 或 60 帧');
  const p = await preparePlan(opts);
  validateCopy(p.script);
  await checkCover(opts.cover);
  const coverHash = digest(opts.cover);
  const paths = location(opts.workspace, opts.out, p.task.e.source.mediaPath);
  const unlock = await reserve(paths.cache);
  try {
    if ((await openTask(opts.task)).stamp !== p.task.stamp || digest(opts.cover) !== coverHash)
      throw Error('排队期间任务或封面已变化');
    const rootConfig = config();
    const scheduler = require('../../../scripts/clipping/resource_scheduler').createClipResourceAdaptiveScheduler({
      rootConfig,
      ownConfig: rootConfig.ownStreamClips,
      log: () => undefined
    });
    const lease = await scheduler.acquire();
    try {
      return await deliver(opts, p, paths, lease.profile, coverHash);
    } finally {
      lease.release();
    }
  } finally {
    unlock();
  }
}
