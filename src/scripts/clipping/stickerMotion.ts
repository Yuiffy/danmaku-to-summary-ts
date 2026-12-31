/** Motion is compiled from known poses and relative time. No asset or
 * model-provided expressions, paths or arbitrary frame rates enter the graph. */
type Sticker = { x: number; y: number; width?: number; heightLimit?: number; motion: 'static' | 'pop' | 'slide' | 'rise' };
type Picture = { inputIndex: number; asset: { animation?: 'green_hand'; sampleStart: number; sampleSeconds: number } };
export const handKey = 'crop=360:720:460:0,format=yuva444p,chromakey=0x64DB08:0.13:0.065,despill=type=green,format=rgba';

type Bounds = { left: number; top: number; outputWidth: number; outputHeight: number };
type Avoid = { x: number; y: number; w: number; h: number; tail: number };

/** Reserve space for the largest pose, not just the smaller resting frame.
 * Try the opposite side and a smaller size before dropping an unsafe sticker. */
export function placeSticker(sticker: Sticker, box: Bounds, width: number, height: number, hand: boolean, avoid?: Avoid) {
    const desired = Math.min(.30, Math.max(hand ? .27 : .22, sticker.width ?? .25));
    const gap = height * .035;
    for (const scale of [1, .86, .72]) {
        const heightLimit = (hand ? .72 : .35) * scale;
        const w = width * desired * scale, h = height * heightLimit;
        const minX = .02 * width + w / 2, minY = .02 * height + h / 2;
        const maxX = width - minX, maxY = .78 * height - h / 2;
        const cy = hand ? height - h / 2 : Math.min(maxY, Math.max(minY, box.top + box.outputHeight / 2));
        const cx = Math.min(maxX, Math.max(minX, box.left + box.outputWidth / 2));
        const sides = [
            { side: 'right', x: box.left + box.outputWidth + gap + w / 2, y: cy },
            { side: 'left', x: box.left - gap - w / 2, y: cy }
        ].sort((a, b) => Math.abs(a.x - sticker.x * width) - Math.abs(b.x - sticker.x * width));
        if (!hand) sides.unshift({ side: 'above', x: cx, y: box.top - gap - h / 2 });
        const place = sides.find(({ side, x, y }) => x >= minX && x <= maxX && y >= minY && (hand || y <= maxY)
            && (!hand || (side === 'left') === (x < width / 2))
            && (!avoid || x + w / 2 + gap < avoid.x || x - w / 2 - gap > avoid.x + avoid.w
                || y + h / 2 + gap < avoid.y || y - h / 2 - gap > avoid.y + avoid.h + avoid.tail));
        if (place) return { ...sticker, x: place.x / width, y: place.y / height,
            width: desired * scale, heightLimit, anchor: 'subject', anchorSide: place.side };
    }
    return null;
}

export function stickerFilters(input: string, picture: Picture, index: number | string,
    row: { start: number; end: number; sticker: Sticker }, width: number, height: number) {
    const s = row.sticker;
    const duration = +(row.end - row.start).toFixed(4);
    const hand = picture.asset.animation === 'green_hand', bottom = hand || s.motion === 'rise';
    const w = Math.max(2, Math.round(width * (s.width ?? .25) / 2) * 2);
    const maxHeight = s.heightLimit ?? (hand ? .72 : .35);
    const h = Math.max(2, Math.round(height * maxHeight / 2) * 2);
    const fit = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2';
    const stream = '[' + picture.inputIndex + ':v:0]';
    const source = hand
        ? [stream + 'trim=start=' + picture.asset.sampleStart + ':duration=' + picture.asset.sampleSeconds,
            'setpts=(PTS-STARTPTS)*' + Math.min(1, duration / picture.asset.sampleSeconds).toFixed(6), 'fps=30', handKey]
        : [stream + 'loop=loop=-1:size=1:start=0', 'fps=30', 'setpts=PTS-STARTPTS', 'trim=duration=' + duration, 'format=rgba'];
    const local = '(t-' + row.start + ')';
    let dx = '0', dy = '0';
    if (!hand && bottom) {
        dy = 'h*(pow(max(0,1-' + local + '/.21),3)+pow(max(0,1-(' + row.end + '-t)/.16),2))';
    } else if (!hand && s.motion === 'slide') {
        dx = (s.x < .5 ? '-' : '') + 'w*.42*pow(max(0,1-' + local + '/.25),3)';
    } else if (!hand && s.motion === 'pop') {
        dy = 'h*.11*exp(-8*' + local + ')*cos(22*' + local + ')';
    }
    // Convert once before the changing scale. An automatic RGB conversion
    // downstream would lock every frame to the small entrance dimensions.
    source.push(fit, 'setsar=1', 'format=yuva420p');
    if (!hand && (s.motion === 'pop' || bottom)) {
        // Use the same centre for the entrance, rebound and release.
        const factor = 'if(lt(t,.15),1-.60*pow(1-t/.15,2),.92+.08*exp(-12*(t-.15))*cos(16*(t-.15)))'
            + '*min(1,.78+max(0,' + duration + '-t)*1.65)';
        source.push("scale=w='max(2,trunc(iw*(" + factor + ")/2)*2)':h=-2:eval=frame");
    }
    source.push('fade=t=in:st=0:d=0.07:alpha=1', 'fade=t=out:st=' + (duration - .14).toFixed(4) + ':d=0.14:alpha=1',
        'setpts=PTS-STARTPTS+' + row.start + '/TB[png' + index + ']');
    const x = 'max(W*.015,min(W*.985-w,' + s.x + '*W-w/2+(' + dx + ')))';
    const y = bottom ? 'H-h+' + dy : 'max(H*.015,min(H*.81-h,' + s.y + '*H-h/2+' + dy + '))';
    return [source.join(','), '[' + input + '][png' + index + "]overlay=x='" + x + "':y='" + y
        + "':enable='gte(t," + row.start + ')*lt(t,' + row.end + ")':eof_action=pass:repeatlast=0[pv" + index + ']'];
}
