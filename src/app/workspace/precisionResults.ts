import type { ClipSummary, PrecisionState } from '../../core/admin/contracts';

type Source = Pick<ClipSummary, 'id' | 'precisionEdits' | 'precisionPreview'>;

/** A mark and a previous delivery can coexist. Only the edited version's receipt counts here. */
export function precisionResult(clip: Source, state?: PrecisionState) {
  const preview = state?.preview;
  if (!clip.precisionEdits?.length && !clip.precisionPreview && !preview) return;
  const versions = (clip.precisionEdits ?? []).map(({ id, title, bvid }) => {
    const bv = bvid?.trim();
    return {
      id, title, href: `/?clip=${id}#review`,
      submission: bv ? { bvid: bv, href: `https://www.bilibili.com/video/${encodeURIComponent(bv)}/` } : undefined,
    };
  });
  return {
    label: versions.some(version => version.submission) ? '精切已投稿' : '已精切',
    versions,
    preview: preview && {
      stale: preview.stale,
      href: preview.available ? `/api/admin/clips/${clip.id}/assets/precision-preview?v=${encodeURIComponent(preview.key)}` : undefined,
    },
  };
}
