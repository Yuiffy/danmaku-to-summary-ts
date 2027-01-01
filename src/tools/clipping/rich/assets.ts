import sharp from 'sharp';
import { join } from 'node:path';
import { config, newFolder, put } from './files';
import { handKey } from '../../../scripts/clipping/stickerMotion';
const library = require('../../../scripts/clipping/creative_assets');
const { runFfmpeg } = require('../../../scripts/clipping/media_runtime');

export interface Asset {
  id: string;
  label: string;
  tags?: string[];
  kind: 'sticker' | 'sound';
  animation?: string;
  usage?: string;
  disabled?: boolean;
  sampleStart?: number;
  sampleSeconds?: number;
  filePath: string;
  sha256: string;
  creator: string;
  license: string;
  sourceUrl?: string;
  note?: string;
  trimDb?: number;
}
export type Catalog = Record<string, Asset>;
const manifest = 'config/clip-creative-assets.json';

export function loadSelection(ids: string[], custom?: string, missing?: { id: string; reason: string }[]): Catalog {
  const wanted = new Set(ids);
  const selected: Catalog = {};
  for (const file of custom ? [manifest, custom] : [manifest]) {
    const loaded = library.loadCreativeAssets({ assetManifest: file }, (rows: Asset[]) =>
      rows.filter((r) => wanted.has(r.id))
    );
    if (missing) missing.push(...loaded.unavailable);
    else if (loaded.unavailable.length) throw Error('素材不可用 ' + JSON.stringify(loaded.unavailable));
    for (const a of Object.values(loaded.assets) as Asset[]) {
      if (Object.hasOwn(selected, a.id)) throw Error('素材编号冲突 ' + a.id);
      selected[a.id] = a;
    }
  }
  return selected;
}

export function rank(rows: Asset[], query: string) {
  const words = [
    ...new Set(
      query
        .trim()
        .toLowerCase()
        .split(/[\s,，、]+/u)
        .filter(Boolean)
    )
  ];
  if (!words.length) throw Error('请输入剧情关键词或素材编号');
  return rows
    .filter((r) => !r.disabled)
    .map((r) => {
      const tags = [r.id, r.kind, r.label, ...(r.tags || [])].filter(Boolean).map((s) => s.toLowerCase());
      const score = words.reduce(
        (v, w) =>
          v +
          (r.id === w
            ? 100
            : tags.includes(w)
              ? 5
              : tags.some((t) => t.includes(w))
                ? 2
                : r.usage?.toLowerCase().includes(w)
                  ? 1
                  : 0),
        0
      );
      return { id: r.id, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

async function sheet(output: string, rows: Asset[]) {
  const width = 180,
    height = 154,
    cols = Math.min(4, rows.length);
  const images: sharp.OverlayOptions[] = [];
  for (const [i, r] of rows.entries()) {
    const left = (i % cols) * width,
      top = Math.floor(i / cols) * height;
    const b =
      r.animation === 'green_hand'
        ? (
            await runFfmpeg(
              [
                '-v',
                'error',
                '-ss',
                String(r.sampleStart! + r.sampleSeconds! * 0.5),
                '-i',
                r.filePath,
                '-vf',
                handKey,
                '-frames:v',
                '1',
                '-f',
                'image2pipe',
                '-c:v',
                'png',
                'pipe:1'
              ],
              { ffmpegPath: config().ownStreamClips.ffmpegPath, stdoutLimit: 4 * 1024 * 1024 }
            )
          ).stdout
        : r.filePath;
    images.push({
      input: await sharp(b)
        .resize(174, 124, { fit: 'contain', background: '#eee9e4' })
        .flatten({ background: '#eee9e4' })
        .png()
        .toBuffer(),
      left,
      top
    });
    images.push({
      input: Buffer.from(
        '<svg width="174" height="24"><text x="6" y="17" font-size="14" fill="white">' + (i + 1) + '</text></svg>'
      ),
      left,
      top: top + 124
    });
  }
  await sharp({
    create: {
      width: width * cols,
      height: height * Math.ceil(rows.length / cols),
      channels: 3,
      background: '#262534'
    }
  })
    .composite(images)
    .jpeg({ quality: 88 })
    .toFile(output);
}

export async function search(query: string, output: string, custom?: string) {
  const rows: Asset[] = [manifest, ...(custom ? [custom] : [])].flatMap((p) => library.library(p).assets);
  const hits = rank(rows, query);
  const ids = hits.slice(0, 20).map((h) => h.id);
  const missing: { id: string; reason: string }[] = [];
  const found = loadSelection(ids, custom, missing);
  const selected = ids.map((i) => found[i]).filter(Boolean);
  const dir = newFolder(output);
  put(dir, 'selection.json', selected);
  const pictures = selected.filter((r) => r.kind === 'sticker');
  const board = pictures.length ? join(dir, 'assets.jpg') : undefined;
  if (board) await sheet(board, pictures);
  return {
    board,
    total: hits.length,
    unavailable: missing.map((x) => x.id),
    details: join(dir, 'selection.json'),
    pictures: pictures.map((r, i) => [i + 1, r.id, r.label, r.animation].filter(Boolean)),
    sounds: selected.filter((r) => r.kind === 'sound').map((r) => [r.id, r.label, r.sampleStart, r.sampleSeconds]),
    uploadAuthorized: false
  };
}
