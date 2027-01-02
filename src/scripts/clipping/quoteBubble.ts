/** Screen coordinates refer to the complete card, including its speech tail.
 * Text, icon and backing share the same entrance instead of stretching the type. */
export type QuoteSide = 'left' | 'center' | 'right';
interface Quote { text: string; y: number; size?: number; side?: QuoteSide }
export const sides = ['left', 'center', 'right'] as const;
const round = Math.round;
const units = (s: string) => Array.from(s).reduce((n, c) => n + (/[ !.,:;ijlIt1]/.test(c) ? .5 : /[a-z0-9]/.test(c) ? .74 : 1), 0);

function wrap(text: string, capacity: number, allowSplit: boolean) {
    // Keep counts and handles intact. Try smaller type before breaking an oversized word.
    const chars = (text.match(/[A-Za-z0-9]+(?:[.:][A-Za-z0-9]+)*|[\s\S]/gu) || [])
        .flatMap(word => allowSplit && units(word) > capacity ? Array.from(word) : [word]);
    const lines: string[] = [];
    while (chars.length) {
        const total = units(chars.join(''));
        const target = total / Math.ceil(total / capacity);
        let n = 1;
        while (n < chars.length && units(chars.slice(0, n).join('')) < target
            && units(chars.slice(0, n + 1).join('')) <= capacity) n++;
        // Prefer the nearby phrase boundary when one more character fits.
        if (chars[n + 1] === ' ' && units(chars.slice(0, n + 1).join('')) <= capacity
            && units(chars.slice(n + 1).join('')) <= capacity) n++;
        if (n < chars.length && /[，。？！、：,.?!]/u.test(chars[n])) {
            if (units(chars.slice(0, n + 1).join('')) <= capacity) n++;
            else if (n > 1) n--;
        }
        lines.push(chars.splice(0, n).join(''));
    }
    return lines;
}

export function bubbleGeometry(quote: Quote, width: number, height: number) {
    const side = quote.side ?? 'center';
    const text = quote.text.replace(/\\/g, '＼').replace(/{/g, '｛').replace(/}/g, '｝').replace(/[\x00-\x1f]/g, ' ').trim();
    if (!text || !sides.includes(side)) throw new Error('Invalid quote bubble');
    const edge = round(width * .027);
    const maxWidth = width * (side === 'center' ? .78 : .32);
    let size = round(height * .09 * Math.max(.94, quote.size ?? 1));
    // Long quotes grow vertically. A narrow side slot is for short reactions.
    const minSize = Math.max(1, round(height * .065));
    for (; size >= minSize; size--) {
        const lines = wrap(text, Math.max(1, Math.floor((maxWidth / size - 1.78) / .99)), size === minSize);
        const w = round(size * (Math.max(...lines.map(units)) * .99 + 1.78));
        const h = round(size * (1.48 + (lines.length - 1) * 1.08));
        const tail = round(size * .32);
        if (side !== 'center' && units(text) <= 10 && lines.length > 2 && size > minSize) continue;
        if (w > maxWidth || h + tail > height * .44) continue;
        const x = side === 'left' ? edge : side === 'right' ? width - edge - w : round((width - w) / 2);
        const y = Math.min(round(quote.y * height), Math.floor(.77 * height - h - tail));
        return { x, y, w, h, size, lines, tail };
    }
    throw new Error('Quote does not fit the safe area. Use a shorter original line, center or scroll.');
}

// ASS cubic curves have exactly three points per section. The tail is part of
// the same path so the dark keyline is continuous over a busy stream background.
function speechPath(w: number, h: number, r: number, tail = 0) {
    const p = (x: number, y: number) => round(x) + ' ' + round(y);
    const k = r * .45;
    return 'm ' + p(r, 0) + ' l ' + p(w - r, 0)
        + ' b ' + p(w - k, 0) + ' ' + p(w, k) + ' ' + p(w, r)
        + ' l ' + p(w, h - r) + ' b ' + p(w, h - k) + ' ' + p(w - k, h) + ' ' + p(w - r, h)
        + (tail ? ' l ' + p(r * 2.6, h) + ' ' + p(r * 1.45, h + tail) + ' ' + p(r * 1.58, h) : '')
        + ' l ' + p(r, h) + ' b ' + p(k, h) + ' ' + p(0, h - k) + ' ' + p(0, h - r)
        + ' l ' + p(0, r) + ' b ' + p(0, k) + ' ' + p(k, 0) + ' ' + p(r, 0);
}

export function bubbleAss(d: Quote, width: number, height: number, times: string) {
    const { x, y, w, h, size, tail, lines } = bubbleGeometry(d, width, height);
    const offset = round(size * .27);
    const move = (x: number, y: number) => '\\move(' + [round(x), round(y) + offset, round(x), round(y), 0, 135].join(',') + ')\\fad(65,125)';
    const vector = (left: number, top: number, path: string, color: string, border = 0) =>
        'Dialogue: 1,' + times + ',Accent,,0,0,0,,{\\an7' + move(left, top) + '\\p1\\bord' + border
        + '\\shad0\\3c&H35182E&\\1c&H' + color + '&}' + path;
    const outline = Math.max(1, round(size * .055));
    const shape = speechPath(w, h, size * .45, tail);
    const dot = size * .122, icon = size * .83;
    const cx = x + size * .76, cy = y + h / 2;
    return [
        vector(x + outline, y + outline * 1.6, shape, '9461FC', outline),
        vector(x, y, shape, 'F4FCFF', outline),
        vector(cx - icon / 2, cy - icon / 2, speechPath(icon, icon, icon / 2), '8450EF'),
        ...[-1, 0, 1].map(i => vector(cx + i * icon * .23 - dot / 2, cy - dot / 2, speechPath(dot, dot, dot / 2), 'FFFFFF')),
        'Dialogue: 2,' + times + ',Bubble,,0,0,0,,{\\an5' + move(x + w / 2 + size * .49, cy)
        + '\\fs' + size + '\\bord0\\shad0\\1c&H35182E&}' + lines.join('\\N')
    ].join('\n');
}
