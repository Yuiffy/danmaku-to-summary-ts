import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import sharp from 'sharp';
import fetch from 'node-fetch';

type Item = {
    id: string; kind: string; label: string; usage: string; tags?: string[]; sha256: string;
    file: string; sourceUrl?: string; downloadUrl?: string; licenseUrl?: string;
    creator: string; license: string; disabled?: boolean; sampleStart?: number; sampleSeconds?: number;
};
const localFile = (directory: string) => path.join(directory, 'library.local.json');

export function suiOutfit(tags: string[] = []) {
    if (!tags.includes('岁己')) return undefined;
    const outfits = tags.filter(tag => tag.startsWith('装扮:'));
    return outfits.length === 1 ? outfits[0].slice(3) || null : null;
}

export function matchesOutfit(tags: string[] | undefined, sticker: { outfit?: string; outfitEvidence?: string }) {
    const required = suiOutfit(tags);
    return required === undefined || (!!required && sticker.outfit === required
        && typeof sticker.outfitEvidence === 'string' && sticker.outfitEvidence.trim().length >= 4);
}
export function localItems(directory: string): Item[] {
    const file = localFile(directory);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

export function originalLinks(html: string) {
    const links = [...html.matchAll(/<a\b[^>]*?\bhref=["'](https:\/\/[^"'<>]+\.png)["'][^>]*>\s*<img\b/gi)]
        .map(match => match[1]).filter(link => {
            const url = new URL(link);
            return !url.username && !url.password && !url.port &&
                /^(?:blogger\.googleusercontent\.com|[1-4]\.bp\.blogspot\.com)$/.test(url.hostname);
        });
    return [...new Set(links)];
}

async function get(url: string) {
    const response = await fetch(url, { redirect: 'error', timeout: 30000, size: 12 * 1024 * 1024 });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.buffer();
}

/** Local Sound effects are short, unedited PCM takes. Do not index the
 * continuation file or expose its location in prompts or sidecars. */
export function effectSeconds(bytes: Buffer) {
    if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) + 8 !== bytes.length
        || bytes.toString('ascii', 8, 16) !== 'WAVEfmt ' || bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1
        || bytes.readUInt16LE(22) !== 2 || bytes.readUInt32LE(24) !== 48000 || bytes.readUInt32LE(28) !== 192000
        || bytes.readUInt16LE(32) !== 4 || bytes.readUInt16LE(34) !== 16 || bytes.toString('ascii', 36, 40) !== 'data'
        || bytes.readUInt32LE(40) + 44 !== bytes.length || bytes.length % 4 !== 0) throw new Error('Expected stereo 48 kHz PCM16 WAV');
    const duration = (bytes.length - 44) / 192000;
    if (duration < .3 || duration > 4) throw new Error('Expected a sound effect lasting 0.3–4 seconds');
    return duration;
}

export async function acquire(directory: string, existing: Item[], args: string[], download = get) {
    const [kind, source, label, keywords, usage, index] = args;
    if (kind === 'soundgen') {
        if (!label || !keywords || !usage || !/\.wav$/i.test(source) || fs.statSync(source).size > 4 * 192000 + 44) {
            throw new Error('Expected a short Sound WAV, label, tags and usage');
        }
        const bytes = fs.readFileSync(source);
        const sampleSeconds = effectSeconds(bytes);
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        const duplicate = existing.find(a => a.sha256 === sha256);
        if (duplicate) return duplicate.id;
        const id = 'soundgen_' + sha256.slice(0, 16);
        return storeLocal(directory, { id, kind: 'sound', label, tags: ['音效', kind, ...keywords.split(/[,，]/)], usage,
            sha256, file: id + '.wav', creator: 'OpenAI Sound', license: '本地生成音效', sampleStart: 0, sampleSeconds }, bytes);
    }
    const ira = kind === 'irasutoya';
    if (ira && !/^https:\/\/www\.irasutoya\.com\/\d{4}\/\d{2}\/[\w-]+\.html$/.test(source)) throw new Error('Expected an official work page');
    if (!ira && kind !== 'imagegen') throw new Error('Expected irasutoya or imagegen');
    const links = ira ? originalLinks((await download(source)).toString('utf8')) : [];
    if (ira && !label) return links;
    const url = links[Number(index || 0)];
    if (!label || !keywords || !usage || (ira && !url)) throw new Error('Expected name, comma-separated tags, usage and valid image index');
    const bytes = ira ? await download(url) : fs.readFileSync(source);
    const image = sharp(bytes, { limitInputPixels: 16777216 });
    const meta = await image.metadata();
    if (meta.format !== 'png' || !meta.hasAlpha || (meta.pages || 1) > 1) throw new Error('Expected a transparent static PNG');
    const alpha = await image.extractChannel('alpha').raw().toBuffer();
    if (!alpha.includes(0) || !alpha.some(x => x > 128)) throw new Error('Invalid transparency');
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const duplicate = existing.find(a => a.sha256 === sha256);
    if (duplicate) return duplicate.id;
    const id = kind + '_' + sha256.slice(0, 16);
    const item: Item = { id, kind: 'sticker', label, tags: ['贴纸', kind, ...keywords.split(/[,，]/)], usage,
        sha256, file: id + '.png', ...(ira ? { sourceUrl: source, downloadUrl: url, licenseUrl: 'https://www.irasutoya.com/p/terms.html',
            creator: 'みふねたかし / いらすとや', license: 'いらすとや 利用規約' } :
            { creator: 'OpenAI ImageGen', license: '本地生成，遵循角色使用要求' }) };
    return storeLocal(directory, item, bytes);
}

function storeLocal(directory: string, item: Item, bytes: Buffer) {
    const { id } = item;
    fs.mkdirSync(directory, { recursive: true });
    const file = localFile(directory);
    const lock = fs.openSync(file + '.lock', 'wx');
    try {
        const items = localItems(directory);
        if (items.some(row => row.id === id)) return id;
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(path.join(directory, item.file), bytes);
        fs.writeFileSync(tmp, JSON.stringify([...items, item], null, 2));
        fs.renameSync(tmp, file);
    } finally {
        fs.closeSync(lock);
        fs.unlinkSync(file + '.lock');
    }
    return id;
}

const recentFile = (directory: string) => path.join(directory, 'recent.jsonl');
export function logUse(directory: string, ids: string[]) {
    if (ids.length) fs.appendFileSync(recentFile(directory), JSON.stringify([...new Set(ids)]) + '\n');
}
export function recentUses(directory: string): string[][] {
    const file = recentFile(directory);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).slice(-8).map(line => JSON.parse(line)) : [];
}

export function shortlist(items: Item[], text: string, recent: string[][], seed: string, note = '') {
    const requested = new Set(note.match(/[a-z][a-z0-9_]+/g) || []);
    const ranked = items.map(item => {
        const hits = [item.label, ...(item.tags || [])].filter(tag => tag.length > 1 && (text.includes(tag) || note.includes(tag))).length;
        const pinned = Number(requested.has(item.id));
        const repeats = recent.filter(ids => ids.includes(item.id)).length;
        const tie = crypto.createHash('sha256').update(seed + ':' + item.id).digest('hex');
        return { item, repeats, hits, tie, pinned };
    }).sort((a, b) => b.pinned - a.pinned || b.hits - a.hits || a.repeats - b.repeats || a.tie.localeCompare(b.tie));
    // Keep one choice per costume visible to the visual pass even when speech never mentions clothes.
    const selected = new Set(ranked.filter(row => row.pinned).map(row => row.item));
    const seen = new Set<string>();
    for (const { item } of ranked) {
        const outfit = suiOutfit(item.tags);
        if (!outfit || seen.has(outfit)) continue;
        selected.add(item);
        seen.add(outfit);
        if (seen.size === 4) break;
    }
    for (const { item } of ranked) if (suiOutfit(item.tags) !== null) selected.add(item);
    return [...selected].slice(0, 16);
}

// Generic catalog/identity tags alone do not establish that a reaction fits this beat.
const genericTags = new Set(['岁己', '小岁', '地雷岁', '通用', '贴纸', '游戏', '直播', '表情', '反应', 'imagegen', 'irasutoya', 'いらすとや']);
export function contextualStickers(items: Item[], profile: { kind: string; tone: string } | null,
    moments: { id: string; speechIds: string[]; reason: string }[], speech: { id: string; text: string }[],
    recent: string[][], seed: string) {
    if (profile?.tone !== 'comic' || ['tutorial', 'performance'].includes(profile.kind)) return [];
    const cues = new Map(speech.map(row => [row.id, row.text]));
    const evidence = moments.map(row => ({ id: row.id, text: [row.reason, ...row.speechIds.map(id => cues.get(id))].join(' ') }));
    const matches = new Map<string, string[]>();
    for (const item of items) {
        if (item.kind !== 'sticker' || item.disabled || suiOutfit(item.tags) === null) continue;
        const terms = [item.label, ...(item.tags || [])].filter(tag => tag?.length >= 2 && !genericTags.has(tag) && !tag.startsWith('装扮:'));
        const ids = evidence.filter(row => terms.some(tag => row.text.includes(tag))).map(row => row.id);
        if (ids.length) matches.set(item.id, ids);
    }
    const candidates = items.filter(item => matches.has(item.id));
    return shortlist(candidates, evidence.map(row => row.text).join(' '), recent, seed)
        .slice(0, 8).map(item => ({ ...item, momentIds: matches.get(item.id)! }));
}

export function fitsMoment(assets: Record<string, { kind: string; tags?: string[]; momentIds?: string[] }>, moment: string,
    sticker: { id: string; outfit?: string; outfitEvidence?: string }) {
    const asset = assets[sticker.id];
    return asset?.kind === 'sticker' && asset.momentIds?.includes(moment) === true && matchesOutfit(asset.tags, sticker);
}
