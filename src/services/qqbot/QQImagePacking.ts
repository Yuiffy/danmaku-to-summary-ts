import sharp from 'sharp';
import { QQ_IMAGE_INPUT_LIMIT, QQ_IMAGE_NORMALIZED_BYTES } from './QQImageInputPolicy';

export interface QQImagePacking { sources: number[][]; references: number[][]; packed: boolean }

function uploadSlots(sourceCount: number, referenceCount: number) {
  if (![sourceCount, referenceCount].every(count => Number.isSafeInteger(count) && count >= 0)) throw new Error('Invalid QQ image counts');
  const limit = QQ_IMAGE_INPUT_LIMIT;
  const sourceBudget = referenceCount > limit && sourceCount > 0
    ? Math.min(limit - 1, Math.max(1, Math.round(limit * (sourceCount / (sourceCount + referenceCount)))))
    : Math.max(1, limit - referenceCount);
  const sources = Math.min(sourceCount, sourceBudget);
  return { sources, references: Math.min(referenceCount, limit - sources) };
}

/** Keep sources before identity references and use the minimum necessary merging. Indices are zero-based. */
export function qqImagePacking(sourceCount: number, referenceCount: number): QQImagePacking {
  const slots = uploadSlots(sourceCount, referenceCount);
  const groups = (count: number, slots: number) => {
    const result: number[][] = [];
    for (let index = 0; index < count; index++) {
      const group = Math.floor(index * slots / count);
      (result[group] ||= []).push(index);
    }
    return result;
  };
  return { sources: groups(sourceCount, slots.sources), references: groups(referenceCount, slots.references),
    packed: sourceCount + referenceCount > QQ_IMAGE_INPUT_LIMIT };
}

export function qqImagePackingNotice(sourceCount: number, referenceCount: number): string {
  const slots = uploadSlots(sourceCount, referenceCount);
  return sourceCount + referenceCount > QQ_IMAGE_INPUT_LIMIT
    ? `这次素材超过单次上传张数上限，将按编号合并为拼图后提交（${sourceCount}张原图、${referenceCount}张角色参考，共${slots.sources + slots.references}张上传图）；小字和细节可能有所损失。` : '';
}

/** Scale the grid before decoding tiles so growing source counts do not grow the output canvas. */
export function qqImageGrid(count: number, columns: number, cellWidth: number, cellHeight: number, label: number, maxEdge: number) {
  const rows = Math.ceil(count / columns);
  const scale = Math.min(1, maxEdge / Math.max(columns * cellWidth, rows * (cellHeight + label)));
  const width = Math.max(1, Math.floor(cellWidth * scale));
  const height = Math.max(1, Math.floor(cellHeight * scale));
  const labelHeight = Math.max(1, Math.floor(label * scale));
  const tileHeight = height + labelHeight;
  if (columns * width > maxEdge || rows * tileHeight > maxEdge) throw new Error('QQ image sheet exceeds pixel budget');
  return { width, height, labelHeight, tileHeight, sheetWidth: columns * width, sheetHeight: rows * tileHeight };
}

/** High-resolution numbered input sheets, independent of the smaller planning overview. */
export async function qqImagePackedBuffers(buffers: readonly Buffer[], groups: readonly number[][],
  kind: 'SOURCE' | 'CHARACTER', signal: AbortSignal): Promise<Buffer[]> {
  const result: Buffer[] = [];
  for (const group of groups) {
    signal.throwIfAborted();
    if (group.length === 1) { result.push(buffers[group[0]]); continue; }
    const columns = Math.ceil(Math.sqrt(group.length));
    const { width, height, labelHeight, tileHeight, sheetWidth, sheetHeight } = qqImageGrid(group.length, columns, 768, 1024, 40, 6144);
    const tiles: sharp.OverlayOptions[] = [];
    for (const [position, index] of group.entries()) {
      signal.throwIfAborted();
      const label = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${labelHeight}">` +
        `<rect width="100%" height="100%" fill="#202124"/><text x="${Math.floor(width / 48)}" y="${Math.max(1, Math.floor(labelHeight * .725))}" fill="white" font-family="Arial" font-size="${Math.max(1, Math.floor(labelHeight * .65))}">${kind} ${index + 1}</text></svg>`);
      const tile = await sharp(buffers[index], { limitInputPixels: 25_000_000 }).rotate()
        .resize(width, height, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' })
        .extend({ top: labelHeight, bottom: 0, left: 0, right: 0, background: '#202124' })
        .composite([{ input: label, left: 0, top: 0 }]).png().toBuffer();
      tiles.push({ input: tile, left: position % columns * width, top: Math.floor(position / columns) * tileHeight });
    }
    const encode = (quality: number) => sharp({ create: { width: sheetWidth, height: sheetHeight, channels: 3,
      background: '#202124' } }).composite(tiles).jpeg({ quality }).toBuffer();
    let sheet = await encode(92);
    if (sheet.length > QQ_IMAGE_NORMALIZED_BYTES) sheet = await encode(75);
    signal.throwIfAborted();
    if (sheet.length > QQ_IMAGE_NORMALIZED_BYTES) throw new Error('QQ input collage too large');
    result.push(sheet);
  }
  return result;
}

export function qqImagePackingPrompt(packing: QQImagePacking): string[] {
  if (!packing.packed) return [];
  return ['上传素材已按编号拼图以适配张数上限。SOURCE编号对应原始输入图片序号；CHARACTER编号对应下文角色参考顺序。拼图不是新的剧情场景，不复制编号、边框或空白到成品；按编号分别处理每格，不串角色、不遗漏原图。',
    ...packing.sources.map((group, index) => `上传图${index + 1}包含原图${group.map(item => item + 1).join('、')}${group.length > 1 ? '，按SOURCE编号逐行从左到右读取' : ''}。`),
    ...packing.references.map((group, index) => `上传图${packing.sources.length + index + 1}包含角色参考${group.map(item => item + 1).join('、')}${group.length > 1 ? '，按CHARACTER编号逐行从左到右读取' : ''}；仅用于角色身份，不作为漫画页。`)];
}
