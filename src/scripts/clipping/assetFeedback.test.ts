export {};
const fs = require('fs'), os = require('os'), path = require('path');
const { recordFeedback, applyFeedback, readFeedback, saveSuggestions, matchesAsset } = require('./assetFeedback.ts');
const { loadCreativeAssets } = require('./creative_assets');
const { buildCreativeFilter } = require('./creative_plan');

test('feedback applies per excerpt, AI can only suggest, disabled assets drop out of the render pool', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-feedback-'));
    try {
        const file = path.join(dir, 'test.wav');
        fs.writeFileSync(file, 'test');
        const entry = { id: 'clip', file: 'test.wav', kind: 'sound', label: '笑声', tags: ['剧场'],
            sampleStart: 0, sampleSeconds: 2, license: 'test', creator: 'fixture', sourceUrl: 'https://example.test',
            downloadUrl: 'https://example.test', licenseUrl: 'https://example.test',
            sha256: require('crypto').createHash('sha256').update('test').digest('hex') };
        const manifest = path.join(dir, 'manifest.json');
        fs.writeFileSync(manifest, JSON.stringify({ version: 1, cacheDirectory: dir, assets: [entry] }));
        const load = () => loadCreativeAssets({ assetManifest: manifest }).assets.clip;
        expect(matchesAsset(entry, ['笑声', '剧场', 'max=2'])).toBe(true);
        expect(matchesAsset(entry, ['min=3'])).toBe(false);
        saveSuggestions(dir, [entry], [{ id: 'clip', note: '复查', action: 'disable' }, { id: 'other', note: 'skip' }], 'review');
        expect(readFeedback(dir)).toHaveLength(1);
        expect(load().suggestion).toBe('复查');
        recordFeedback(dir, entry, 'disable', '噪音');
        expect(load()).toBeUndefined();
        recordFeedback(dir, entry, 'enable', '通过');
        expect(() => recordFeedback(dir, entry, 'volume', 'test', 13)).toThrow();
        recordFeedback(dir, entry, 'volume', '偏响', -4);
        expect(load().trimDb).toBe(-4);
        expect(applyFeedback({ ...entry, sampleStart: 3 }, readFeedback(dir)).trimDb).toBeUndefined();
        const graph = buildCreativeFilter({ effects: [{ start: 0, end: 2, sound: { id: 'clip' } }], duration: 3 },
            { width: 640, height: 360 }, 0, 3, 'sub.ass', null, { '0:sound': { inputIndex: 1, asset: load() } });
        expect(graph).toContain('volume=-4dB');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a selected library laugh wins ties without defeating rotation', () => {
    const { rotateLaughter } = require('./creative_profile');
    const assets = Object.fromEntries(['first', 'soft'].map(id => [id, {
        id, family: 'laughter', kind: 'sound', intensity: 'light', sha256: id, sampleStart: 0, sampleSeconds: 2
    }]));
    const effects = ['one', 'two'].map(momentId => ({ momentId, sound: { id: 'soft', intensity: 'light' } }));
    const result = rotateLaughter({ effects }, assets, { laughAssets: ['first', 'soft'] });
    expect(result.effects.map((row: any) => row.sound.id)).toEqual(['soft', 'first']);
});

test('gallery treats free text as data and shows the actual excerpt status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-gallery-'));
    try {
        const { libraryCommand } = require('./assetFeedback.ts');
        const file = libraryCommand(dir, [{ id: 'asset', note: '</script><script>bad()' }], ['gallery'],
            [{ id: 'asset', reason: 'disabled' }], path.join(__dirname, 'assetGallery.html'));
        const html = fs.readFileSync(file, 'utf8');
        expect(html).not.toContain('</script><script>bad()');
        expect(html).toContain('"status":"disabled"');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
