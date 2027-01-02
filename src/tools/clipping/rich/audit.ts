import * as fs from 'node:fs';
import * as path from 'node:path';
import { strict as assert } from 'node:assert';
import sharp from 'sharp';
import { richStoryboard } from '../../../workflows/clipping/richAssets';
import { checkEditorialTimeline, prepareEditorialReview } from '../prepareEditorialReview';
import { digest, inside, mediaTask, put, read, round } from './files';
import { Evidence } from './packet';
import { frameList, timeline, Mapping } from './timeline';

export function verifySums(dir: string) {
  const real = fs.realpathSync.native(dir);
  const sums = new Map<string, string>();
  for (const line of fs
    .readFileSync(path.join(real, 'SHA256SUMS.txt'), 'utf8')
    .replace(/^\uFEFF/u, '')
    .trimEnd()
    .split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})  (.+)$/u.exec(line);
    if (!match) throw Error('摘要清单行格式错误');
    const file = path.resolve(real, match[2]);
    if (
      !inside(real, file) ||
      path.relative(file, fs.realpathSync.native(file)) ||
      sums.has(file) ||
      !fs.statSync(file).isFile() ||
      !fs.statSync(file).size ||
      digest(file) !== match[1]
    )
      throw Error('导出校验失败 ' + match[2]);
    sums.set(file, match[1]);
  }
  return sums;
}

type SoundProof = { id: string; start: number; end: number; addedRms: number };
type Story = ReturnType<typeof richStoryboard>;
export function checkStory(e: Evidence, story: Story, effects: SoundProof[]) {
  const chat = [...e.audience, ...(e.nearby || [])];
  const sounds = story.shots.filter((s) => s.sound);
  if (!Array.isArray(effects) || sounds.length !== effects.length) throw Error('音效清单数量不匹配');
  for (const [i, s] of sounds.entries()) {
    const p = effects[i];
    if (
      !p ||
      s.sound !== p.id ||
      !Number.isFinite(p.start) ||
      Math.abs(p.start - s.soundAt!) > 0.002 ||
      !Number.isFinite(p.end) ||
      p.end <= p.start ||
      !Number.isFinite(p.addedRms) ||
      p.addedRms <= 0
    )
      throw Error(s.id + ' 缺少对应音效测量');
  }
  for (const s of story.shots) {
    if (s.quote && !chat.some((d) => d.text === s.quote)) throw Error(s.id + ' 找不到引用的 XML 原文');
    if (s.quoteStyle === 'bubble' && (!s.quote || s.sound !== 'bubble_pop' || s.soundAt !== s.start)) {
      throw Error(s.id + ' 缺少同步气泡音');
    }
  }
}

export async function checkCover(file: string) {
  const image = sharp(file);
  const meta = await image.metadata();
  if (
    !meta.width ||
    !meta.height ||
    meta.width < 640 ||
    meta.height < 360 ||
    !['jpeg', 'png'].includes(meta.format || '')
  )
    throw Error('封面尺寸或格式不正确');
  await image.resize(320).raw().toBuffer();
}

export function measure(
  e: Evidence,
  map: Mapping,
  story: Story,
  master: string,
  phone: string,
  effects: SoundProof[],
  sheet?: string
) {
  checkStory(e, story, effects);
  const frames = frameList(
    map,
    story.shots.map((s) => ({ ...s, reason: s.reason || '' }))
  );
  const measured = mediaTask('audit', {
    media: e.source.mediaPath,
    spans: map.spans,
    duration: map.timeline.duration,
    frames,
    master,
    phone,
    effects,
    cutSheet: sheet && path.join(path.dirname(sheet), 'master-cuts.jpg'),
    sheet
  });
  return {
    ...measured,
    clock: 'elapsed_since_container_start',
    shots: story.shots.length,
    bubbles: story.bubbles,
    bubblePops: story.bubblePops,
    sounds: story.sounds,
    uploadAuthorized: false
  };
}

export function summary(result: ReturnType<typeof measure>) {
  return {
    status: result.issues.length ? 'needs_review' : 'technical_pass',
    duration: result.duration,
    shots: result.shots,
    bubbles: result.bubbles,
    bubblePops: result.bubblePops,
    sounds: result.sounds,
    segments: result.sourceWindows.length,
    minCorr: Math.min(...result.sourceWindows.map((w: { corr: number }) => w.corr)),
    maxOffsetMs: Math.max(...result.sourceWindows.map((w: { offsetMs: number }) => Math.abs(w.offsetMs))),
    seams: result.seamsChecked,
    visualSamples: result.visualSamples,
    issues: result.issues,
    manualReview: 'pending',
    uploadAuthorized: false
  };
}

// Re-open an archived preview without changing its metadata, including after registration or publication.
// Only the sealed export manifest is trusted for media. Never approve or regenerate a historical draft.
export async function audit(e: Evidence, input: string, out: string) {
  const dir = fs.realpathSync.native(input);
  const sums = verifySums(dir);
  const pkg = read(path.join(dir, 'upload.json'));
  const checked = (p: string) => {
    const name = path.resolve(dir, p);
    if (!sums.has(name)) throw Error('文件未在导出清单中 ' + path.basename(p));
    return name;
  };
  const edit = read(checked('edit.json'));
  const id =
    edit.ordinaryId ??
    edit.originalClipId ??
    edit.original?.ordinaryId ??
    edit.original?.id ??
    edit.bases?.[0]?.clipId;
  if (id !== undefined && Number(id) !== e.clipId) throw Error('工程原编号不符');
  const edlFile = checked(pkg.edlPath);
  assert(edlFile.endsWith('.edl.json'), '需要独立剪辑工程');
  const edl = read(edlFile);
  const vfile = checked(edlFile.replace(/\.edl\.json$/u, '.verification.json'));
  const verification = read(vfile);
  const master = checked(pkg.output.mediaPath),
    srt = checked(pkg.output.srtPath);
  const cover = checked(edlFile.replace(/\.edl\.json$/u, '_cover.jpg'));
  const phones = [...sums.keys()].filter(
    (p) => path.dirname(p) === dir && p !== master && /手机.*\.mp4$/iu.test(path.basename(p))
  );
  if (phones.length !== 1 || path.resolve(e.baseline.mediaPath) === master) throw Error('需要独立正片和唯一手机预览');
  if (
    path.resolve(edl.source) !== path.resolve(e.source.mediaPath) ||
    String(edl.sourceBytes) !== e.source.mediaBytes ||
    Number(edl.sourceMtime) !== fs.statSync(e.source.mediaPath).mtimeMs ||
    edl.srtSha256 !== e.source.srtSha256 ||
    edl.xmlSha256 !== e.source.xmlSha256
  )
    throw Error('原录播、字幕或弹幕已改变');
  checkEditorialTimeline(edl, verification);
  for (const file of [edlFile, master, srt, phones[0], cover, checked('edit.json')]) {
    assert.equal(
      verification.hashes[path.basename(file)],
      sums.get(file),
      '质检记录与导出文件不符 ' + path.basename(file)
    );
  }
  const plan = edit.creativePlan ?? edit.plan ?? edit;
  const story = richStoryboard(plan);
  const map = timeline(e, {
    clipId: e.clipId,
    keep: edl.editorial.keep.map((s: { start: number; end: number }) => [round(s.start), round(s.end)])
  });
  assert(
    Math.abs(plan.duration - map.timeline.duration) < 0.002 && plan.sourceId === map.editorial.sourceId,
    '工程时长或源文件不匹配'
  );
  assert(
    verification.audioQa?.status === 'passed' && verification.audioQa.issues?.length === 0,
    '缺少音效和原声质检'
  );
  const { segments } = require('../../../scripts/topic_clipper').parseTopicSrt(srt);
  assert(
    segments.length > 0 &&
      segments.length === verification.cueCount &&
      segments.every(
        (s: { start: number; end: number }) =>
          s.start >= 0 && s.end > s.start && s.end <= map.timeline.duration + 0.002
      ),
    '字幕时轴或行数异常'
  );
  await checkCover(cover);
  const pending = !pkg.ownStreamHumanReview && (pkg.status === undefined || pkg.status === 'pending_review');
  if (pending) prepareEditorialReview(path.join(dir, 'upload.json'), false, true);
  const result = measure(e, map, story, master, phones[0], verification.audioQa.effects, path.join(out, 'phone.jpg'));
  put(out, 'audit.json', {
    ...result,
    hashes: Object.fromEntries([master, phones[0], cover, srt, vfile].map((p) => [path.basename(p), sums.get(p)]))
  });
  return { clipId: e.clipId, files: sums.size, preflight: pending ? 'checked' : 'archived', ...summary(result), out };
}
