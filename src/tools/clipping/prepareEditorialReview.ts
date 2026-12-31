/** Bind a local 1x editorial export to the source and media that were verified
 * during the edit. This command neither grants approval nor touches the queue. */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { strict as assert } from 'node:assert';

const { fileDigest, sourceSnapshot, readRenderedSourceEvidence, sourceEvidenceHash } = require('../../scripts/review_rendered_clip');
const { writeJsonAtomic } = require('../../scripts/clipping/candidate_subtitles');
type Segment = { start: number; end: number };
type Plan = { sourceWindow: Segment; version: number; mode: string; sourceId: string; keep: Segment[] };
type Archive = {
  source: string; sourceBytes: string | number; sourceMtime: string | number;
  srtSha256: string; xmlSha256: string; editorial: Plan; cover: string;
  timeline: { duration: number; keep: (Segment & { speed: number })[] };
};
type Verification = {
  hashes: Record<string, string>; fullDecode: string; duration: number; cueCount: number;
  seamsChecked: number; seamsFlagged: number; sourceWindows: { at: number; source: number; corr: number; offsetMs: number }[];
};
const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.0011;
const same = (a: string, b: string) => realpathSync.native(a) === realpathSync.native(b);
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/u, ''));

export function checkEditorialTimeline(edl: Archive, verified: Verification) {
  const { sourceWindow: window, keep } = edl.editorial;
  assert(edl.editorial.version === 1 && edl.editorial.mode === 'editorial' && edl.editorial.sourceId === basename(edl.source),
    'Unsupported editorial plan or source identity');
  assert(Number.isFinite(window.start) && window.start >= 0 && Number.isFinite(window.end) && window.end > window.start &&
    keep.length > 0 && keep.length === edl.timeline.keep.length, 'Missing editorial intervals');
  assert(verified.fullDecode === 'passed' && verified.seamsFlagged === 0 && verified.seamsChecked === keep.length - 1,
    'Unverified video or edit seams');
  let end = window.start, elapsed = 0;
  for (const [i, row] of keep.entries()) {
    const clip = edl.timeline.keep[i];
    assert(Number.isFinite(row.start) && Number.isFinite(row.end) && row.start >= end && row.end > row.start &&
      row.end <= window.end && clip.speed === 1 && close(clip.start + window.start, row.start) &&
      close(clip.end + window.start, row.end), 'Invalid original or relative keep interval');
    const next = elapsed + (row.end - row.start);
    const checks = verified.sourceWindows.filter(w => w.at >= elapsed && w.at < next);
    assert(checks.length > 0 && checks.every(w => close(w.source, row.start + w.at - elapsed) &&
      Number.isFinite(w.corr) && w.corr >= .8 && Math.abs(w.offsetMs) <= 40), 'Missing or mismatched source audio checks');
    end = row.end;
    elapsed = next;
  }
  assert(close(edl.timeline.duration, elapsed) && close(verified.duration, elapsed), 'Edited duration mismatch');
}

/** Only a still-pending local export with its original edit-time evidence is eligible. */
export function prepareEditorialReview(file: string, apply = false, forWeb = false) {
  file = realpathSync.native(file);
  const before = readFileSync(file, 'utf8');
  const m = JSON.parse(before);
  // The checked EDL is authoritative. Only fill omitted fields on a fresh draft,
  // never rewrite a disagreement or silently repair an existing binding.
  const fresh = !m.manualRevisionSource;
  if (fresh && m.mode === 'local_review' && m.edlPath) {
    const local = (p: string) => resolve(dirname(file), p);
    m.edlPath = local(m.edlPath);
    const stem = m.edlPath.replace(/\.edl\.json$/u, '');
    m.output = { metadataPath: file, mediaPath: stem + '.mp4', srtPath: stem + '.srt', ...m.output };
    for (const part of [m.source, m.output]) {
      for (const key of ['mediaPath', 'srtPath', 'xmlPath', 'coverPath', 'metadataPath']) {
        if (part?.[key]) part[key] = local(part[key]);
      }
    }
    if (m.status === undefined) m.status = 'pending_review';
    if (m.researchDraft === undefined) m.researchDraft = true;
    if (m.uploadReady === undefined) m.uploadReady = false;
    if (m.qaRequired === undefined) m.qaRequired = true;
    if (m.publicCopyPending === undefined) m.publicCopyPending = true;
  }
  assert(m.mode === 'local_review' && m.status === 'pending_review' && m.researchDraft === true &&
    !m.uploadReady && !m.publicationApproved && !m.ownStreamHumanReview && !m.automaticPublicationRequired &&
    !m.publicationKind && !m.renderedSubtitles && !m.rebuildRequired && !m.selectionRejection &&
    m.output?.burnedSubtitles === true && same(m.output.metadataPath, file), 'Only unapproved local editorial drafts are supported');
  const edlPath = realpathSync.native(m.edlPath);
  assert(edlPath.endsWith('.edl.json'), 'Expected an .edl.json timeline');
  const base = dirname(dirname(edlPath));
  const sums = new Map(readFileSync(join(base, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/u).map(line => {
    const match = /^([a-f0-9]{64})  (.+)$/u.exec(line);
    assert(match, 'Invalid SHA256SUMS entry');
    return [match[2], match[1]] as const;
  }));
  const verify = (path: string) => {
    const rel = relative(base, realpathSync.native(path)).replace(/\\/gu, '/');
    assert(!isAbsolute(rel) && !rel.startsWith('../') && sums.has(rel) && statSync(path).size, 'Missing exported file or digest');
    const digest = fileDigest(path);
    assert.equal(digest, sums.get(rel), 'File changed after export: ' + basename(path));
    return digest;
  };
  const edlSha256 = verify(edlPath);
  const edl: Archive = json(edlPath);
  const verificationFile = edlPath.replace(/\.edl\.json$/u, '.verification.json');
  const verificationSha256 = verify(verificationFile);
  const verified: Verification = json(verificationFile);
  checkEditorialTimeline(edl, verified);
  const recordedRoom = /^录制-([1-9]\d*)-\d{8}-\d{6}-\d+-/u.exec(basename(edl.source))?.[1];
  if (forWeb) {
    assert(String(m.upload?.roomId || m.roomId || recordedRoom || '').trim(), '原录播文件名无法识别房间号，请填写 roomId');
    assert(m.copy?.title?.trim() && m.copy?.description?.trim(), '请填写精切标题和简介');
  }
  if (fresh) {
    if (m.editPlan === undefined) m.editPlan = edl.editorial;
    if (m.timeline === undefined) m.timeline = edl.timeline;
    if (m.window === undefined) m.window = { ...edl.editorial.sourceWindow, duration: verified.duration };
    if (m.output.duration === undefined) m.output.duration = verified.duration;
    if (m.output.coverPath === undefined) m.output.coverPath = edlPath.replace(/\.edl\.json$/u, '_cover.jpg');
    if (m.copy && m.copy.coverText === undefined) m.copy.coverText = edl.cover;
    if (m.source && m.source.mediaPath === undefined) m.source.mediaPath = edl.source;
    if (m.roomId === undefined) m.roomId = m.upload?.roomId || recordedRoom;
    if (m.upload?.tags === undefined && m.copy && m.copy.tags === undefined) {
      const name = m.upload?.streamerName || m.streamerName;
      m.copy.tags = name ? [name, '直播切片'] : ['直播切片'];
    }
  }
  const snapshot = sourceSnapshot(m);
  assert(same(edl.source, snapshot.mediaPath) && String(edl.sourceBytes) === snapshot.mediaBytes &&
    Number(edl.sourceMtime) === statSync(snapshot.mediaPath).mtimeMs &&
    edl.srtSha256 === snapshot.srtSha256 && !!edl.xmlSha256 && edl.xmlSha256 === snapshot.xmlSha256,
  'Recording, original subtitles or danmaku changed after export');
  assert(isDeepStrictEqual(m.editPlan, edl.editorial) && isDeepStrictEqual(m.timeline, edl.timeline) &&
    m.window.start === edl.editorial.sourceWindow.start && m.window.end === edl.editorial.sourceWindow.end &&
    close(m.window.duration, verified.duration) && close(m.output.duration, verified.duration), 'Review timeline does not match the export');
  const video = verify(m.output.mediaPath), subtitles = verify(m.output.srtPath), cover = verify(m.output.coverPath);
  assert(verified.hashes[basename(edlPath)] === edlSha256 && verified.hashes[basename(m.output.mediaPath)] === video &&
    verified.hashes[basename(m.output.srtPath)] === subtitles && m.copy.coverText === edl.cover &&
    same(m.output.coverPath, edlPath.replace(/\.edl\.json$/u, '_cover.jpg')), 'Files do not belong to this edit');
  const count = readFileSync(m.output.srtPath, 'utf8').split(/\r?\n/u).filter(line => line.includes(' --> ')).length;
  assert(count > 0 && count === verified.cueCount, 'Verified subtitle count mismatch');
  const evidence = readRenderedSourceEvidence(m);
  const original = sourceEvidenceHash(m);
  assert(evidence.cues.length && (!original || original === evidence.sourceSha256), 'Original subtitle evidence changed');
  const binding = { version: 1, kind: 'verified_editorial', sourceSha256: evidence.sourceSha256, sourceSnapshot: snapshot,
    edlSha256, verificationSha256, video, subtitles, cover, coverText: edl.cover, editPlan: edl.editorial };
  if (m.manualRevisionSource) assert.deepEqual(m.manualRevisionSource, binding, 'Cannot replace a saved source binding');
  assert(isDeepStrictEqual(snapshot, sourceSnapshot(m)) && readFileSync(file, 'utf8') === before, 'Source or review changed while verifying');
  if (apply && !m.manualRevisionSource) writeJsonAtomic(file, { ...m, manualRevisionSource: binding,
    output: { ...m.output, srtSegmentCount: count } });
  return { metadata: file, sourceSha256: evidence.sourceSha256, kept: edl.editorial.keep.length, count,
    applied: apply, uploadAuthorized: false };
}

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: { metadata: { type: 'string' }, apply: { type: 'boolean' } } });
    assert(values.metadata, 'Usage: --metadata <pending local review JSON> [--apply]');
    console.log('EDITORIAL_REVIEW_RESULT: ' + JSON.stringify(prepareEditorialReview(resolve(values.metadata), values.apply)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
