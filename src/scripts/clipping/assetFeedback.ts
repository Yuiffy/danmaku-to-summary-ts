import * as fs from 'node:fs';
import * as path from 'node:path';

type Asset = {
    id: string; sha256: string; kind: string; sampleStart?: number; sampleSeconds?: number;
    label: string; tags?: string[]; usage: string; family?: string; intensity?: string;
    disabled?: boolean; trimDb?: number; note?: string; suggestion?: string;
};
type Feedback = {
    key: string; time: string; action: 'note' | 'disable' | 'enable' | 'volume' | 'suggest';
    note: string; db?: number; source?: string;
};
const key = (a: Asset) => [a.id, a.sha256, a.sampleStart, a.sampleSeconds].join(':');
const log = (directory: string) => path.join(directory, 'feedback.jsonl');

export function readFeedback(directory: string): Feedback[] {
    const file = log(directory);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
}

export function recordFeedback(directory: string, asset: Asset, action: Feedback['action'], note: string, db?: number, source?: string) {
    if (!asset || !['note', 'disable', 'enable', 'volume', 'suggest'].includes(action)
        || typeof note !== 'string' || !note.trim() || note.length > 300
        || (action === 'volume' && (asset.kind !== 'sound' || !Number.isFinite(db) || Math.abs(Number(db)) > 12))) {
        throw new Error('Invalid asset feedback (note required, sound volume -12..12 dB)');
    }
    const event: Feedback = { key: key(asset), time: new Date().toISOString(), action, note: note.trim(), db, source };
    fs.mkdirSync(directory, { recursive: true });
    fs.appendFileSync(log(directory), JSON.stringify(event) + '\n');
}

export function applyFeedback(asset: Asset, events: Feedback[]): Asset {
    const result = { ...asset };
    for (const event of events) {
        if (event.key !== key(asset)) continue;
        if (event.action === 'suggest') { result.suggestion = event.note; continue; }
        delete result.suggestion;
        if (event.action === 'disable' || event.action === 'enable') result.disabled = event.action === 'disable';
        if (event.action === 'volume' && Number.isFinite(event.db) && Math.abs(Number(event.db)) <= 12) result.trimDb = event.db;
        result.note = event.note;
    }
    return result;
}

export function matchesAsset(a: Asset, terms: string[]) {
    const text = [a.id, a.kind, a.label, a.family, a.intensity, a.usage, a.note, a.suggestion, ...(a.tags || [])].join(' ').toLowerCase();
    return terms.every(term => {
        const range = /^(min|max)=(\d+(?:\.\d+)?)$/.exec(term);
        if (range) return a.sampleSeconds != null && (range[1] === 'min' ? a.sampleSeconds >= +range[2] : a.sampleSeconds <= +range[2]);
        return text.includes(term.toLowerCase());
    });
}

export function saveSuggestions(directory: string, used: Asset[], rows: unknown, source: string) {
    if (!Array.isArray(rows)) return;
    for (const row of rows.slice(0, 8)) {
        const asset = used.find(a => a.id === row?.id);
        if (asset && typeof row.note === 'string' && row.note.trim()) {
            recordFeedback(directory, asset, 'suggest', row.note.slice(0, 300), undefined, source);
        }
    }
}
type LibraryEntry = Asset & { file: string; sourceUrl: string; creator: string; license: string };
export function libraryCommand(directory: string, entries: LibraryEntry[], args: string[], unavailable: {id: string; reason: string}[], template: string) {
    const [command, ...terms] = args;
    const [id, value, ...rest] = terms;
    if (command === 'history') return readFeedback(directory).filter(row => !id || row.key.startsWith(id + ':'));
    if (command !== 'search' && command !== 'gallery') {
        const entry = entries.find(row => row.id === id);
        if (!entry || !['volume', 'note', 'disable', 'enable'].includes(command)) throw new Error('Unknown asset or command');
        const volume = command === 'volume';
        recordFeedback(directory, entry, command as Feedback['action'], (volume ? rest : terms.slice(1)).join(' '), volume ? Number(value) : undefined);
        return applyFeedback(entry, readFeedback(directory));
    }
    const rows = entries.map(row => ({ ...row, status: unavailable.find(item => item.id === row.id)?.reason || 'ready' }));
    const candidates = path.join(directory, 'qq-candidates.json');
    if (fs.existsSync(candidates)) {
        for (const row of JSON.parse(fs.readFileSync(candidates, 'utf8'))) {
            if (row.kind === 'candidate' && /^qq_[a-f0-9]{16}\.(gif|jpeg|png)$/.test(row.file)) {
                rows.push({ ...row, status: 'candidate' });
            }
        }
    }
    const official = path.join(directory, 'sui-official.json');
    if (fs.existsSync(official)) {
        for (const row of JSON.parse(fs.readFileSync(official, 'utf8'))) {
            if (row.kind === 'official' && /^sui_(room|up|collection)_\d+\.png$/.test(row.file)) {
                rows.push({ ...row, status: 'official' });
            }
        }
    }
    if (command === 'search') return rows.filter(row => matchesAsset(row, terms)).map(row => ({
        id: row.id, name: row.label, type: row.kind, tags: row.tags, seconds: row.sampleSeconds ?? null,
        usage: row.usage, status: row.status, trimDb: row.trimDb, note: row.note, suggestion: row.suggestion
    }));
    const file = path.join(directory, 'index.html');
    fs.writeFileSync(file, fs.readFileSync(template, 'utf8')
        .replace('/*CATALOG*/', () => JSON.stringify(rows).replace(/</g, '\\u003c')));
    return file;
}
