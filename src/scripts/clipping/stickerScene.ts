/** A staged shot has a confirmed full-bleed crop. Each layer is a catalog
 * reference, with times relative to that shot and a maximum screen footprint.
 * Numeric coordinates are measured after the crop, including the pop peak. */
type Box = { x: number; y: number; width: number; height: number };
type Lens = { x: number; y: number; scale: number; targetBox: Box; framing?: string; target: string };
type Layer = {
    id: string; x: number; y: number; width: number; heightLimit: number;
    motion: 'pop' | 'slide' | 'static' | 'rise'; delay: number; duration: number;
    outfit?: string; outfitEvidence?: string;
};
type Library = Record<string, { kind: string; animation?: string; tags?: string[]; disabled?: boolean }>;
const valid = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min - 1e-6 && n <= max + 1e-6;

export function subjectAfterCrop(zoom: Lens) {
    const box = zoom?.targetBox;
    if (zoom?.framing !== 'fill' || zoom.target !== 'avatar' || !box ||
        !valid(zoom.x, 0, 1) || !valid(zoom.y, 0, 1) || !valid(zoom.scale, 1.15, 5)
        || !valid(box.width, .025, .8) || !valid(box.height, .025, .8)
        || !valid(box.x, 0, 1 - box.width) || !valid(box.y, 0, 1 - box.height)) throw new Error('A staged shot needs a verified avatar crop');
    const size = 1 / zoom.scale;
    const project = (origin: number, centre: number) => (origin - Math.max(0, Math.min(1 - size, centre - size / 2))) * zoom.scale;
    const x = project(box.x, zoom.x), y = project(box.y, zoom.y);
    const width = box.width * zoom.scale, height = box.height * zoom.scale;
    if (!valid(x, 0, 1 - width) || !valid(y, 0, 1 - height)) throw new Error('Full-frame crop would clip the subject');
    return { x, y, width, height };
}

/** Protect the readable area even while the bubble rises into place. A late
 * prop can use the space vacated by that entrance. */
export function checkQuotePlacement(card: { x: number; y: number; w: number; h: number; size: number; tail: number },
    frame: { width: number; height: number }, zoom: Lens, layers: Layer[] = []) {
    const pad = Math.ceil(card.size * .15);
    const overlaps = (box: Box, delay: number) =>
        box.x * frame.width < card.x + card.w + pad && (box.x + box.width) * frame.width > card.x - pad
        && (box.y + box.height) * frame.height > card.y - pad
        && box.y * frame.height < card.y + card.h + card.tail + pad + (delay < .135 ? Math.round(card.size * .27) : 0);
    if (overlaps(subjectAfterCrop(zoom), 0)) throw new Error('Quote bubble overlaps the face after cropping');
    for (const layer of layers) {
        const travel = layer.motion === 'slide' ? layer.width * .42 : 0;
        const box = { x: layer.x - layer.width / 2 - (layer.x < .5 ? travel : 0), width: layer.width + travel,
            y: layer.motion === 'rise' ? 1 - layer.heightLimit : layer.y - layer.heightLimit / 2, height: layer.heightLimit };
        if (overlaps(box, layer.delay)) throw new Error('Quote bubble overlaps sticker layer ' + layer.id);
    }
}

export function stickerScene(scene: { kind: string; layers: Layer[]; clearOfSubject: boolean }, zoom: Lens,
    seconds: number, assets: Library, matchesOutfit: (tags: string[] | undefined, layer: Layer) => boolean) {
    const face = subjectAfterCrop(zoom);
    if (scene.kind !== 'composition' || scene.clearOfSubject !== true || !Array.isArray(scene.layers)
        || scene.layers.length < 1 || scene.layers.length > 10) throw new Error('Invalid sticker composition');
    let hands = 0;
    const layers = scene.layers.map((layer, i) => {
        if (!layer || typeof layer.id !== 'string') throw new Error('Missing sticker layer');
        const { id, x, y, width, heightLimit, motion, delay, duration } = layer;
        const asset = assets[id];
        const bottom = motion === 'rise';
        if (!asset || asset.disabled || asset.kind !== 'sticker' || !matchesOutfit(asset.tags, layer)
            || !['pop', 'slide', 'static', 'rise'].includes(motion)
            || !valid(width, .045, .48) || !valid(heightLimit, .06, bottom ? .95 : .78)
            || !valid(delay, 0, seconds) || !valid(duration, .25, seconds - delay)
            || !valid(x, width / 2 + .015, .985 - width / 2)
            || (bottom ? y !== 1 : !valid(y, heightLimit / 2 + .015, .81 - heightLimit / 2))
            || (asset.animation === 'green_hand' && (!bottom || ++hands > 1 || duration < .6))) {
            throw new Error('Invalid sticker layer ' + (i + 1) + ' for ' + id + ' (asset, outfit, safe area or timing)');
        }
        const top = bottom ? 1 - heightLimit : y - heightLimit / 2;
        if (x + width / 2 > face.x - .012 && x - width / 2 < face.x + face.width + .012
            && top + heightLimit > face.y - .012 && top < face.y + face.height + .012) {
            throw new Error('Sticker layer ' + (i + 1) + ' overlaps the face after cropping');
        }
        return { id, x, y, width, heightLimit, motion, delay, duration,
            ...(asset.tags?.includes('岁己') ? { outfit: layer.outfit, outfitEvidence: layer.outfitEvidence?.slice(0, 160) } : {}) };
    });
    return { kind: 'composition', clearOfSubject: true, layers };
}
