type Box = { x: number; y: number; width: number; height: number };
type Zoom = { scale: number; x: number; y: number; targetBox?: Box };

export function validPortrait(box: Box, face: Box) {
    return !!box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
        && box.width > 0 && box.width <= .36 && box.height > 0 && box.height <= .65
        && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1 && box.y + box.height <= 1
        && box.x <= face.x && box.y <= face.y
        && box.x + box.width >= face.x + face.width && box.y + box.height >= face.y + face.height;
}

// Round outwards on the chroma grid so the boundary never trims a moving chin.
export function portraitGeometry(box: Box, width: number, height: number) {
    const left = 2 * Math.floor(box.x * width / 2), top = 2 * Math.floor(box.y * height / 2);
    const cropW = Math.min(width, 2 * Math.ceil((box.x + box.width) * width / 2)) - left;
    const cropH = Math.min(height, 2 * Math.ceil((box.y + box.height) * height / 2)) - top;
    return { left, top, cropX: left, cropY: top, cropW, cropH, outputWidth: cropW, outputHeight: cropH };
}

export function overlapsDetail(zoom: Zoom, window: Box) {
    const size = 1 / zoom.scale;
    const origin = (v: number) => Math.max(0, Math.min(1 - size, v - size / 2));
    const target = zoom.targetBox ?? { x: zoom.x, y: zoom.y, width: 0, height: 0 };
    const x = (target.x - origin(zoom.x)) / size, y = (target.y - origin(zoom.y)) / size;
    return x < window.x + window.width + .008 && x + target.width / size > window.x - .008
        && y < window.y + window.height + .008 && y + target.height / size > window.y - .008;
}
