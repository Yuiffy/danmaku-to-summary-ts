export {};
const fs = require('fs'), path = require('path'), os = require('os');
const { acquire, originalLinks, shortlist, logUse, recentUses } = require('./assetSourcing.ts');
const { loadCreativeAssets } = require('./creative_assets');

test('local Sound effects accept only short PCM takes, verify the sample span and keep the signed state out of the catalog', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-import-'));
    const wav = path.join(dir, 'drop.wav'), manifest = path.join(dir, 'manifest.json');
    const args = ['soundgen', wav, '贴上', '贴图,道具', '短促纸卡声'];
    const bytes = Buffer.alloc(44 + 96000);
    bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(48000, 24); bytes.writeUInt32LE(192000, 28);
    bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
    try {
        fs.writeFileSync(wav, 'wrong');
        await expect(acquire(dir, [], args)).rejects.toThrow('PCM16');
        fs.writeFileSync(wav, bytes);
        fs.writeFileSync(manifest, JSON.stringify({ version: 1, cacheDirectory: dir, assets: [] }));
        const id = await acquire(dir, [], args);
        const { assets } = loadCreativeAssets({ assetManifest: manifest });
        expect(assets[id]).toMatchObject({ kind: 'sound', sampleStart: 0, sampleSeconds: .5, file: id + '.wav' });
        expect(await acquire(dir, Object.values(assets), args)).toBe(id);
        const local = path.join(dir, 'library.local.json');
        const catalog = JSON.parse(fs.readFileSync(local, 'utf8'));
        expect(catalog).toHaveLength(1);
        expect(JSON.stringify(catalog)).not.toContain('drop.wav');
        catalog[0].sampleSeconds = .7;
        fs.writeFileSync(local, JSON.stringify(catalog));
        expect(loadCreativeAssets({ assetManifest: manifest }).unavailable[0].reason).toContain('duration');
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
});

test('temporary official acquisition verifies provenance, transparency and reuses exact bytes', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-temp-'));
    const page = 'https://www.irasutoya.com/2020/02/blog-post_29.html';
    const image = 'https://blogger.googleusercontent.com/img/a.png';
    const html = '<a href="' + image + '"><img /></a><a href="https://example.com/b.png"><img /></a>';
    try {
        expect(originalLinks(html)).toEqual([image]);
        const bytes = await require('sharp')(Buffer.from([0, 0, 0, 0, 0, 0, 0, 255]), { raw: { width: 2, height: 1, channels: 4 } }).png().toBuffer();
        const download = async (url: string) => url === page ? Buffer.from(html) : bytes;
        const args = ['irasutoya', page, '笑', '开心,笑', '轻松'];
        await expect(acquire(directory, [], ['irasutoya', 'https://example.com'], download)).rejects.toThrow('official');
        const id = await acquire(directory, [], args, download);
        const assetManifest = path.join(directory, 'catalog.json');
        fs.writeFileSync(assetManifest, JSON.stringify({ version: 1, assets: [], cacheDirectory: directory }));
        const { assets } = loadCreativeAssets({ assetManifest });
        expect(assets[id].label).toBe('笑');
        expect(await acquire(directory, Object.values(assets), args, download)).toBe(id);
        for (let n = 0; n < 10; n++) logUse(directory, [String(n)]);
        expect(recentUses(directory)).toHaveLength(8);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('shortlist keeps topical matches, limits prompt size and rotates recently used stickers', () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ id: String(i), label: '物品', tags: [i === 21 ? '抽卡' : '休息'] }));
    const rows = shortlist(items, '抽卡', [['21', '2']], 'test');
    expect(rows).toHaveLength(16);
    expect(rows[0].id).toBe('21');
    expect(rows).not.toContain(items[2]);
    const pin = { ...items[2], id: 'imagegen_test' };
    expect(shortlist([...items, pin], '抽卡', [], 'test', '选用 imagegen_test')[0]).toBe(pin);
});

test('match each Sui outfit independently and reserve visual options even without costume keywords', () => {
    const { matchesOutfit, shortlist } = require('./assetSourcing.ts');
    const generic = Array.from({ length: 20 }, (_, i) => ({ id: String(i), label: '生气' }));
    const specific = ['JK', '地雷系', '小猫帽'].map(id => ({ id, label: '偷瞄', tags: ['岁己', '装扮:' + id] }));
    const candidates = shortlist([...generic, ...specific], '生气', [], 'clip');
    expect(candidates).toHaveLength(16);
    expect(candidates).toEqual(expect.arrayContaining(specific));
    const seen = { outfit: 'JK', outfitEvidence: 'M1F1 格纹领结和彩色发夹' };
    expect(matchesOutfit(specific[0].tags, seen)).toBe(true);
    expect(matchesOutfit(specific[1].tags, seen)).toBe(false);
    expect(matchesOutfit(specific[2].tags, {})).toBe(false);
    expect(matchesOutfit(['岁己'], seen)).toBe(false);
    expect(matchesOutfit(undefined, {})).toBe(true);
});

test('original-pace reaction art needs this moment’s evidence, an installed sticker and a matching outfit', () => {
    const { contextualStickers, fitsMoment } = require('./assetSourcing.ts');
    const items = [
        { id: 'shy', kind: 'sticker', label: '偷瞄', tags: ['岁己', '装扮:JK', '心虚'] },
        { id: 'ordinary', kind: 'sticker', label: '睡着', tags: ['游戏', '岁己', '装扮:JK'] },
        { id: 'hidden', kind: 'sticker', label: '心虚', disabled: true },
        { id: 'laugh', kind: 'sound', label: '心虚' }
    ];
    const moments = [{ id: 'M1', speechIds: ['S1'], reason: '岁己开始游戏' }, { id: 'M2', speechIds: ['S2'], reason: '反问' }];
    const speech = [{ id: 'S1', text: '看我操作' }, { id: 'S2', text: '我哪有心虚' }, { id: 'S3', text: '睡着了' }];
    const select = (kind, tone) => contextualStickers(items, { kind, tone }, moments, speech, [], 'demo');
    const selected = select('conversation', 'comic');
    expect(selected).toEqual([{ ...items[0], momentIds: ['M2'] }]);
    for (const [kind, tone] of [['conversation', 'serious'], ['gameplay', 'neutral'], ['performance', 'comic'], ['tutorial', 'comic']]) {
        expect(select(kind, tone)).toEqual([]);
    }
    const assets = { shy: selected[0] }, sticker = { id: 'shy', outfit: 'JK', outfitEvidence: '原帧2看见格纹领结' };
    expect(fitsMoment(assets, 'M1', sticker)).toBe(false);
    expect(fitsMoment(assets, 'M2', { ...sticker, outfit: '小猫帽' })).toBe(false);
    expect(fitsMoment(assets, 'M2', { id: 'question' })).toBe(false);
    expect(fitsMoment(assets, 'M2', sticker)).toBe(true);
});
