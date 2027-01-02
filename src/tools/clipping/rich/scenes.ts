import type { Evidence } from './packet';
import type { Catalog } from './assets';
import { round } from './files';
import { Beat, Cue, Cut, frameList, timeline, validateCues } from './timeline';
import { richStoryboard } from '../../../workflows/clipping/richAssets';
import { subjectAfterCrop, checkQuotePlacement } from '../../../scripts/clipping/stickerScene';
import { bubbleGeometry } from '../../../scripts/clipping/quoteBubble';

const creative = require('../../../scripts/clipping/creative_plan');
const { prepareCreativeDraft } = require('../../../scripts/clipping/creative_preflight');
const { layoutSubtitleAss } = require('../../../scripts/clipping/creative_layout');
const { srtText } = require('../../../scripts/clipping/creative_subtitles');
const { buildBurnAssContentFromSrt } = require('../../../scripts/clipping/topic_subtitles');
const { calculateSubtitleStyle } = require('../../../scripts/clipping/subtitle_encoding');
const { effectAssetIds, creativeInputs } = require('../../../scripts/clipping/creative_assets');

export type Camera = {
  center: [number, number];
  scale: number;
  box: [number, number, number, number];
  safeToCrop: true;
  push?: number;
};
type Prop = {
  id: string;
  at: [number, number];
  size: [number, number];
  motion?: 'pop' | 'slide' | 'static' | 'rise';
  delay?: number;
  duration?: number;
  outfit?: string;
  outfitEvidence?: string;
};
type Quote = {
  id: string;
  side?: 'left' | 'right' | 'center';
  y?: number;
  size?: number;
  db?: number;
  contextReason?: string;
};
type Sound = { id: string; offsetSeconds?: number; levelDb?: number; durationSeconds?: number };
type Shot = Beat & {
  camera?: string;
  hold?: boolean;
  layers?: Prop[];
  quote?: Quote;
  sound?: Sound | string;
  filter?: string;
  faceInset?: object;
  focusInset?: object;
  speechIds?: string[];
};
export interface Script extends Cut {
  version: 1;
  cues: Cue[];
  shots: Shot[];
  captions?: 'coral' | 'white';
  cameras?: Record<string, Camera>;
  copy: { title: string; description: string; coverText: string; tags: string[] };
}
export const settings = creative.creativeSettings({
  style: 'compact',
  focusPlacement: 'source',
  music: false,
  filters: true,
  soundEffects: true,
  danmakuRequired: false
});
export const resolution = { width: 1920, height: 1080 };

export function requested(script: Script): string[] {
  return [
    ...new Set(
      script.shots.flatMap((s) =>
        [...(s.layers || []).map((l) => l.id), typeof s.sound === 'string' ? s.sound : s.sound?.id].filter(
          (i): i is string => !!i
        )
      )
    )
  ];
}

const audience = (e: Evidence) => [...e.audience, ...(e.nearby || [])];
function quoteFor(e: Evidence, q: Quote) {
  const d = audience(e).find((d) => d.id === q.id);
  if (
    !d ||
    !/^(?:D|SC)[1-9]\d*$/u.test(q.id) ||
    ((d.time < e.sourceWindow.start || d.time >= e.sourceWindow.end) && !q.contextReason?.trim()) ||
    typeof d.text !== 'string' ||
    !d.text.trim() ||
    d.text.trim() !== d.text ||
    /[{}\\\r\n]/u.test(d.text) ||
    Object.keys(q).some((k) => !['id', 'side', 'y', 'size', 'db', 'contextReason'].includes(k))
  ) {
    throw Error('气泡只接受本条 XML 原文编号和样式，不能手填、节选或改写 ' + q.id);
  }
  return {
    danmaku: { text: d.text, style: 'bubble', side: q.side ?? 'left', y: q.y ?? 0.12, size: q.size ?? 1.06 },
    sound: { id: 'bubble_pop', offsetSeconds: 0, levelDb: q.db ?? -6 }
  };
}

function scene(e: Evidence, script: Script, s: Shot, i: number) {
  const momentId = 'M' + (i + 1);
  if (
    Object.keys(s).some(
      (k) =>
        ![
          'start',
          'end',
          'reason',
          'camera',
          'hold',
          'layers',
          'quote',
          'filter',
          'sound',
          'faceInset',
          'focusInset',
          'speechIds'
        ].includes(k)
    )
  )
    throw Error(momentId + ' 未知分镜字段，请检查拼写');
  if (s.quote && s.sound) throw Error(momentId + ' 气泡自带同步嘟声，不叠第二个音效');
  const camera =
    s.camera && script.cameras && Object.hasOwn(script.cameras, s.camera) ? script.cameras[s.camera] : undefined;
  if (s.camera && !camera) throw Error(momentId + ' 找不到指定机位');
  const zoom = camera && {
    target: 'avatar',
    framing: 'fill',
    safeToCrop: camera.safeToCrop,
    x: camera.center[0],
    y: camera.center[1],
    scale: camera.scale,
    targetBox: { x: camera.box[0], y: camera.box[1], width: camera.box[2], height: camera.box[3] }
  };
  const layers = s.layers?.map((l) => {
    if (
      Object.keys(l).some(
        (k) => !['id', 'at', 'size', 'motion', 'delay', 'duration', 'outfit', 'outfitEvidence'].includes(k)
      )
    )
      throw Error(momentId + ' 未知图层字段');
    return {
      id: l.id,
      x: l.at[0],
      y: l.at[1],
      width: l.size[0],
      heightLimit: l.size[1],
      motion: l.motion ?? 'pop',
      delay: l.delay ?? 0,
      duration: l.duration ?? round(s.end - s.start - (l.delay ?? 0)),
      outfit: l.outfit,
      outfitEvidence: l.outfitEvidence
    };
  });
  return {
    momentId,
    reason: s.reason,
    visualConfirmed: true,
    frameIds: [0, 1, 2].map((j) => momentId + 'F' + j),
    zoom,
    faceInset: s.faceInset,
    focusInset: s.focusInset,
    filter: s.filter,
    sticker: layers && { kind: 'composition', clearOfSubject: true, layers },
    sound: s.sound,
    ...(s.quote && quoteFor(e, s.quote))
  };
}

/** Only called after checking the director's receipt against the exact source frame sheets. */
export function compile(e: Evidence, script: Script, assets: Catalog, config: object) {
  if (script.version !== 1) throw Error('需要 version: 1 导演稿');
  const map = timeline(e, script),
    duration = map.timeline.duration,
    frames = frameList(map, script.shots);
  const cues = validateCues(script.cues, duration);
  const moments = creative.validateMoments(
    {
      moments: script.shots.map((s) => ({
        start: s.start,
        end: s.end,
        reason: s.reason,
        speechIds: s.speechIds ?? cues.filter((c) => c.start < s.end && c.end > s.start).map((c) => c.id)
      }))
    },
    cues,
    duration,
    settings
  );
  const raw = { effects: script.shots.map((s, i) => scene(e, script, s, i)) };
  const srt = srtText(cues);
  const style = {
    ...calculateSubtitleStyle(1920, 1080, config),
    playResX: 1920,
    playResY: 1080,
    fontSize: 110,
    outline: 8,
    shadow: 4,
    marginV: 20,
    maxCharsPerLine: 15
  };
  const base = buildBurnAssContentFromSrt(srt, style);
  const subtitleAss =
    script.captions === 'white'
      ? base
      : base.replace('&H00FFFFFF,&H000000FF,&H00000000,&H00000000,', '&H006668F4,&H000000FF,&H00FFFFFF,&H002D172D,');
  if ((subtitleAss.match(/^Dialogue:/gmu) || []).length !== cues.length) throw Error('烧录字幕与核听行数不符');
  const plan = prepareCreativeDraft(raw, {
    moments,
    sourceId: map.editorial.sourceId,
    duration,
    settings,
    assets,
    resolution,
    subtitleAss,
    subtitleStyle: style,
    evidence: { audience: audience(e) }
  });
  if (plan.audioAdjustments?.length || plan.effects.length !== script.shots.length) {
    throw Error('预检删减了镜头或声音，请主动调整时长或落点 ' + JSON.stringify(plan.audioAdjustments));
  }
  const wrappedQuotes: { moment: string; lines: string[] }[] = [];
  for (const [i, shot] of script.shots.entries()) {
    const fx = plan.effects[i];
    if (
      shot.quote &&
      (fx.sound?.id !== 'bubble_pop' ||
        fx.sound.offsetSeconds !== 0 ||
        fx.danmaku?.text !== raw.effects[i].danmaku?.text)
    ) {
      throw Error(fx.id + ' 气泡原文或入场嘟声丢失');
    }
    if (shot.quote) {
      const { lines } = bubbleGeometry(fx.danmaku, resolution.width, resolution.height);
      if (lines.length > 1) wrappedQuotes.push({ moment: 'M' + (i + 1), lines });
    }
    const camera = shot.camera ? script.cameras![shot.camera] : null;
    if (camera?.push !== undefined) {
      if (!Number.isFinite(camera.push) || camera.push < 0.1 || camera.push > Math.min(0.8, shot.end - shot.start))
        throw Error(fx.id + ' 推镜秒数无效');
      // Verify the extra margin at the beginning of the eased camera move as well.
      const z = { ...fx.zoom, scale: fx.zoom.scale - 0.08 };
      subjectAfterCrop(z);
      if (fx.danmaku) checkQuotePlacement(bubbleGeometry(fx.danmaku, 1920, 1080), resolution, z, fx.sticker?.layers);
      if (fx.sticker)
        require('../../../scripts/clipping/stickerScene').stickerScene(
          fx.sticker,
          z,
          shot.end - shot.start,
          assets,
          require('../../../scripts/clipping/assetSourcing').matchesOutfit
        );
    }
  }
  plan.timeline = map.timeline;
  const selected = [...new Set<string>(plan.effects.flatMap(effectAssetIds))].filter((k) => assets[k]);
  plan.assetDigests = Object.fromEntries(selected.map((k) => [k, assets[k].sha256]));
  creative.assertRenderPlan(plan, map.timeline.sourceDuration, settings, assets);
  const inputs = creativeInputs(plan, assets);
  const subtitles = layoutSubtitleAss(subtitleAss, plan, style);
  const graphics = creative.stickerAss(plan, 1920, 1080, style.fontName);
  const quotes = script.shots.flatMap((s, i) =>
    s.quote
      ? [
          {
            moment: 'M' + (i + 1),
            ...audience(e).find((d) => d.id === s.quote!.id),
            contextReason: s.quote.contextReason
          }
        ]
      : []
  );
  return { map, plan, frames, quotes, wrappedQuotes, cues, srt, subtitles, graphics, inputs, story: richStoryboard(plan) };
}
export type Compiled = ReturnType<typeof compile>;
