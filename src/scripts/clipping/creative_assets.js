'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const projectRoot = path.resolve(__dirname, '../../..');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readCatalog(manifestPath) {
    const file = path.resolve(projectRoot, manifestPath);
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (catalog.version !== 1 || !Array.isArray(catalog.assets) || catalog.assets.length > 1000) throw new Error('Invalid creative asset catalog');
    const directory = path.resolve(projectRoot, catalog.cacheDirectory);
    const seen = new Set();
    for (const asset of catalog.assets) {
        const hand = asset.kind === 'sticker' && asset.animation === 'green_hand';
        if (!/^[a-z][a-z0-9_]{1,60}$/.test(asset.id) || seen.has(asset.id) || !['sticker', 'sound'].includes(asset.kind)
            || (asset.animation != null && !hand)
            || path.basename(asset.file) !== asset.file || !/^[a-z0-9_-]+\.[a-z0-9]+$/.test(asset.file)
            || !(hand ? /\.mp4$/ : asset.kind === 'sound' ? /\.(mp3|wav)$/ : /\.png$/).test(asset.file)
            || !/^[a-f0-9]{64}$/.test(asset.sha256) || !asset.license || !asset.creator
            || ![asset.sourceUrl, asset.licenseUrl, asset.downloadUrl].every(url => typeof url === 'string' && url.startsWith('https://'))) {
            throw new Error('Invalid creative asset entry');
        }
        seen.add(asset.id);
        if (hand && (!Number.isFinite(asset.sampleStart) || asset.sampleStart < 0
            || !Number.isFinite(asset.sampleSeconds) || asset.sampleSeconds < .6 || asset.sampleSeconds > 4)) throw new Error('Invalid hand excerpt');
        if (asset.kind === 'sound' && (!Number.isFinite(asset.sampleStart) || asset.sampleStart < 0
            || !Number.isFinite(asset.sampleSeconds) || asset.sampleSeconds < .3 || asset.sampleSeconds > 4)) throw new Error('Invalid sound excerpt');
    }
    return { ...catalog, directory };
}

function library(manifest) {
    const catalog = readCatalog(manifest);
    const { readFeedback, applyFeedback } = require('./assetFeedback.ts');
    const local = require('./assetSourcing.ts').localItems(catalog.directory);
    const ids = new Set(catalog.assets.map(row => row.id));
    for (const row of local) {
        if (row.kind === 'sound') {
            if (!/^soundgen_[a-f0-9]{16}$/.test(row.id) || ids.has(row.id) || row.file !== row.id + '.wav'
                || !/^[a-f0-9]{64}$/.test(row.sha256) || row.id !== 'soundgen_' + row.sha256.slice(0, 16)
                || row.animation != null || row.sampleStart !== 0 || !Number.isFinite(row.sampleSeconds)
                || row.sampleSeconds < .3 || row.sampleSeconds > 4) throw new Error('Invalid local sound effect');
            ids.add(row.id);
            catalog.assets.push(row);
            continue;
        }
        if (!/^(imagegen|irasutoya)_[a-f0-9]{16}$/.test(row.id) || ids.has(row.id)
            || (row.animation !== undefined && row.animation !== 'poke')
            || row.file !== row.id + '.png' || row.kind !== 'sticker' || !/^[a-f0-9]{64}$/.test(row.sha256)) {
            throw new Error('Invalid local sticker');
        }
        ids.add(row.id);
        // Legacy four-panel sheets are not single stickers. Keep their feedback
        // and files intact, without presenting the sheet to the renderer.
        catalog.assets.push(row.animation === 'poke' ? { ...row, disabled: true } : row);
    }
    const events = readFeedback(catalog.directory);
    return { ...catalog, assets: catalog.assets.map(entry => applyFeedback(entry, events)) };
}

function loadCreativeAssets(settings = {}, select = rows => rows) {
    if (!settings.assetManifest) return { assets: {}, unavailable: [] };
    const catalog = library(settings.assetManifest), assets = {}, unavailable = [];
    for (const entry of select(catalog.assets, catalog.directory)) {
        if (entry.disabled) { unavailable.push({ id: entry.id, reason: "disabled" }); continue; }
        const filePath = path.join(catalog.directory, entry.file);
        try {
            const bytes = fs.readFileSync(filePath);
            if (digest(bytes) !== entry.sha256) throw new Error('asset checksum changed');
            if (entry.id.startsWith('soundgen_') && require('./assetSourcing.ts').effectSeconds(bytes) !== entry.sampleSeconds) throw new Error('Sound duration changed');
            if (entry.animation === 'green_hand') {
                if (bytes.toString('ascii', 4, 8) !== 'ftyp') throw new Error('not MP4');
            } else if (entry.kind === 'sticker' && !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('not PNG');
            assets[entry.id] = { ...entry, filePath };
        } catch (error) { unavailable.push({ id: entry.id, reason: error.message }); }
    }
    return { assets, unavailable, directory: catalog.directory };
}

function assetChoices(assets) {
    return Object.values(assets).map(({ id, kind, label, animation, usage, sampleSeconds, family, intensity, tags, note, suggestion, trimDb, recentCount, momentIds }) => ({ id, kind, label, animation, usage, family, intensity, tags, note, suggestion, trimDb, recentCount, momentIds,
        ...(kind === 'sound' ? { duration: sampleSeconds } : {}) }));
}

function soundId(sound) { return typeof sound === 'string' ? sound : sound?.id; }

function effectInputs(row) {
    const pictures = row.sticker?.kind === 'composition'
        ? row.sticker.layers.map((layer, i) => ['layer' + i, layer.id]) : [['sticker', row.sticker?.id]];
    return [...pictures, ['sound', soundId(row.sound)]].filter(([, id]) => id);
}

function effectAssetIds(row) { return effectInputs(row).map(([, id]) => id); }

function creativeInputs(plan, assets = {}) {
    const args = [], bindings = {};
    for (const [index, row] of plan.effects.entries()) {
        for (const [kind, id] of effectInputs(row)) {
            const asset = assets[id];
            if (kind.startsWith('layer') && asset?.kind !== 'sticker') throw new Error('Missing sticker layer: ' + id);
            if (!asset) continue;
            if (digest(fs.readFileSync(asset.filePath)) !== asset.sha256) throw new Error(`Creative asset changed: ${id}`);
            // Each event gets its own bounded input timeline; no model-supplied paths or URLs.
            const inputIndex = args.length / 2 + 1;
            args.push('-i', asset.filePath);
            bindings[`${index}:${kind}`] = { inputIndex, asset };
        }
    }
    if (plan.music) {
        const asset = assets[plan.music.id];
        if (!asset || asset.kind !== 'music' || digest(fs.readFileSync(asset.filePath)) !== asset.sha256) throw new Error('Background music asset changed');
        bindings.music = { inputIndex: args.length / 2 + 1, asset };
        args.push('-i', asset.filePath);
    }
    return { args, bindings };
}

async function fetchAssets(manifestPath) {
    const fetch = require('node-fetch'), catalog = readCatalog(manifestPath);
    fs.mkdirSync(catalog.directory, { recursive: true });
    const results = [];
    for (const asset of catalog.assets) {
        const file = path.join(catalog.directory, asset.file);
        if (fs.existsSync(file) && digest(fs.readFileSync(file)) === asset.sha256) { results.push({ id: asset.id, status: 'cached' }); continue; }
        const response = await fetch(asset.downloadUrl, { timeout: 30000, size: 12 * 1024 * 1024 });
        if (!response.ok) throw new Error(`Asset ${asset.id}: HTTP ${response.status}`);
        const bytes = await response.buffer();
        if (digest(bytes) !== asset.sha256) throw new Error(`Asset ${asset.id} changed; review the source before updating its hash`);
        const temp = file + `.${process.pid}.tmp`;
        fs.writeFileSync(temp, bytes); fs.renameSync(temp, file);
        results.push({ id: asset.id, status: 'downloaded' });
    }
    return results;
}

if (require.main === module) {
    const [command, manifest = 'config/clip-creative-assets.json'] = process.argv.slice(2);
    if (['irasutoya', 'imagegen', 'soundgen'].includes(command)) {
        const catalog = library('config/clip-creative-assets.json');
        require('./assetSourcing.ts').acquire(catalog.directory, catalog.assets, process.argv.slice(2))
            .then(value => console.log(JSON.stringify(value, null, 2)))
            .catch(error => { console.error(error.message); process.exitCode = 1; });
    } else if (['search', 'gallery', 'history', 'note', 'volume', 'disable', 'enable'].includes(command)) {
        const assetManifest = 'config/clip-creative-assets.json';
        const catalog = library(assetManifest);
        const result = require('./assetFeedback.ts').libraryCommand(catalog.directory, catalog.assets,
            process.argv.slice(2), loadCreativeAssets({ assetManifest }).unavailable, path.join(__dirname, 'assetGallery.html'));
        console.log(JSON.stringify(result, null, 2));
        if (['note', 'volume', 'disable', 'enable'].includes(command)) {
            require('./assetFeedback.ts').libraryCommand(catalog.directory, library(assetManifest).assets,
                ['gallery'], loadCreativeAssets({ assetManifest }).unavailable, path.join(__dirname, 'assetGallery.html'));
        }
    } else (command === 'fetch' ? fetchAssets(manifest) : Promise.resolve(loadCreativeAssets({ assetManifest: manifest })))
        .then(value => console.log(JSON.stringify(value, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { library, loadCreativeAssets, assetChoices, creativeInputs, effectAssetIds, soundId, fetchAssets };
