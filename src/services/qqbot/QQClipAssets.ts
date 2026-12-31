import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { qqDigest, type QQRequest } from './QQPolicy';
import type { QQImageDelivery } from './QQImagePolicy';

interface Row {
  id: string; label: string; file: string; sha256: string; tags: string[]; kind: string;
  license: string; sampleSeconds?: number; sampleStart?: number; disabled?: boolean; qqShare?: boolean;
}
const exec = promisify(execFile);
const read = async (file: string) => fs.readFile(file, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return '';
  throw error;
});

export function qqClipQuery(text: string) {
  const input = text.trim().replace(/[。！!]$/, '');
  const match = /^(搜素材|找素材|取素材|素材库|素材(?=$|[：:\s]))[：:\s]*(.{0,60})$/u.exec(input);
  if (!match && !/^(罐头笑声|搞笑贴图|岁己表情包|岁己收藏集表情包|岁己直播间表情包|岁己充电表情包)$/.test(input)) return;
  const query = (match ? match[2] : input).trim();
  return { query, send: !match || match[1] === '取素材' };
}

async function catalogue(root: string, dir: string) {
  const shared: Row[] = JSON.parse(await read(path.join(root, 'config/clip-creative-assets.json'))).assets;
  const local: Row[] = JSON.parse(await read(path.join(dir, 'library.local.json')) || '[]');
  const official: Row[] = JSON.parse(await read(path.join(dir, 'sui-official.json')) || '[]');
  const events = (await read(path.join(dir, 'feedback.jsonl'))).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const visible = [
    ...shared.filter(a => a.kind === 'sound' && a.license === 'CC0 1.0'),
    ...local.filter(a => a.kind === 'sticker' && a.qqShare === true && /^imagegen_[a-f0-9]{16}$/.test(a.id)),
    ...official.filter(a => a.kind === 'official' && a.qqShare !== false &&
      /^sui_(up|room|collection)_\d+$/.test(a.id) && a.file === a.id + '.png')
  ];
  return visible.filter(a => {
    let disabled = a.disabled;
    const key = [a.id, a.sha256, a.sampleStart, a.sampleSeconds].join(':');
    for (const e of events) if (e.key === key && ['enable', 'disable'].includes(e.action)) disabled = e.action === 'disable';
    return !disabled && /^[a-z][a-z0-9_]{1,60}$/.test(a.id);
  });
}

async function excerpt(file: string, start: number, seconds: number, signal: AbortSignal) {
  const { stdout } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(start), '-i', file,
    '-t', String(seconds), '-vn', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'],
  { signal, timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'buffer' });
  // FFmpeg writes unknown RIFF lengths on a pipe. Finalize for desktop editors.
  const data = stdout.indexOf('data', 12);
  if (data < 12 || stdout.length <= data + 8) throw new Error('Empty clip');
  stdout.writeUInt32LE(stdout.length - 8, 4);
  stdout.writeUInt32LE(stdout.length - data - 8, data + 4);
  return stdout;
}

async function readAsset(dir: string, a: Row) {
  if (!/^[a-z0-9_-]+\.(mp3|wav|png)$/.test(a.file)) throw new Error('Invalid filename');
  const file = path.join(dir, a.file);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 12 * 1024 * 1024) throw new Error('Invalid media');
  const bytes = await fs.readFile(file);
  if (qqDigest(bytes) !== a.sha256) throw new Error('Changed media');
  if (a.kind !== 'sound' && (!a.file.endsWith('.png') || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')) throw new Error('Invalid sticker');
  return { file, bytes };
}

async function preview(dir: string, rows: Row[], signal: AbortSignal) {
  const cols = Math.min(3, rows.length);
  const width = cols * 364 + 16, height = Math.ceil(rows.length / cols) * 352 + 16;
  const layers: sharp.OverlayOptions[] = [];
  for (const [i, a] of rows.entries()) {
    signal.throwIfAborted();
    const { bytes } = await readAsset(dir, a);
    const input = await sharp(bytes, { limitInputPixels: 16_000_000 }).resize(264, 226, {
      fit: 'contain', background: '#00000000'
    }).png().toBuffer();
    const left = 16 + (i % cols) * 364 + (i >= cols ? (2 * cols - rows.length) * 182 : 0);
    const top = 16 + Math.floor(i / cols) * 352;
    const label = Array.from(a.label).slice(0, 10).join('').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const card = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="348" height="336">
      <rect width="348" height="336" rx="24" fill="white"/>
      <g text-anchor="middle" font-family="Microsoft YaHei, sans-serif">
        <text x="174" y="276" font-size="29" font-weight="bold" fill="#202244">${label}</text>
        <text x="174" y="313" font-size="${Math.min(24, Math.floor(512 / a.id.length))}" fill="#5550a6">${a.id}</text>
      </g></svg>`);
    layers.push({ input: card, left, top }, { input, left: left + 42, top: top + 14 });
  }
  return sharp({ create: { width, height, channels: 3, background: '#eeeffc' } }).composite(layers).png().toBuffer();
}

export async function qqClipAssets(root: string, request: QQRequest, signal: AbortSignal, cut = excerpt): Promise<QQImageDelivery | undefined> {
  if (request.scope !== 'group' || request.imageInput || request.videoInput || request.bilibiliInput) return;
  const cmd = qqClipQuery(request.text);
  if (!cmd) return;
  if (!cmd.query) return { text: '搜素材 罐头笑声、搜素材 岁己 表情包、取素材 搞笑贴图。可在末尾加“第2页”。' };
  const dir = path.join(root, 'data/runtime/clip-creative-assets');
  try {
    const page = Number(/第(\d+)页$/.exec(cmd.query)?.[1] || 1);
    const terms = cmd.query.replace(/第\d+页$/, '').replace(/(岁己|直播间|收藏集|充电)的?/g, '$1 ')
      .replace(/(小表情|表情包)/g, ' $1 ').trim().toLowerCase().split(/\s+/);
    if (!terms[0]) return { text: '请加上关键词，例如“搜素材 罐头笑声 第2页”。' };
    const rows = (await catalogue(root, dir)).filter(a => terms.every(term => [a.id, a.label, ...a.tags].join(' ').toLowerCase().includes(term)));
    rows.sort((a,b) => Number(b.id === terms[0]) - Number(a.id === terms[0]) || Number(b.kind === 'official') - Number(a.kind === 'official'));
    const shown = rows.slice((page - 1) * 5, page * 5);
    if (!shown.length || page < 1) return { text: '没有匹配的公开素材，试试“搜素材 笑声”或“搜素材 贴图”。' };
    const list = shown.map(a => a.label + (a.sampleSeconds ? ' ' + a.sampleSeconds + '秒' : '') + ' · ' + a.id).join('\n');
    const info = '共' + rows.length + '项，第' + page + '/' + Math.ceil(rows.length / 5) + '页\n' + list;
    const a = shown[0];
    if (!cmd.send) {
      const text = info + '\n回复“取素材 编号”领取，翻页可在搜索词后加“第2页”。';
      const images = shown.filter(item => item.kind !== 'sound');
      if (!images.length) return { text };
      try {
        const buffer = await preview(dir, images, signal);
        signal.throwIfAborted();
        return { text, image: { file: 'preview.png', reference: true, model: 'clip-asset', prompt: '素材预览',
          sha256: qqDigest(buffer), clipAsset: { buffer, sound: false } } };
      } catch {
        signal.throwIfAborted();
        return { text };
      }
    }
    const { file, bytes } = await readAsset(dir, a);
    const sound = a.kind === 'sound';
    if (sound && !(Number.isFinite(a.sampleStart) && a.sampleStart! >= 0 && a.sampleSeconds! >= .3 && a.sampleSeconds! <= 4)) throw new Error('Invalid duration');
    const buffer = sound ? await cut(file, a.sampleStart!, a.sampleSeconds!, signal) : bytes;
    signal.throwIfAborted();
    const name = a.id + (sound ? '.wav' : '.png');
    const caption = a.kind === 'official' ? '岁己' + (a.id.startsWith('sui_collection_') ? '收藏集' : '直播间') + '官方表情 · ' + a.label
      : a.label + (sound ? ' · CC0 · ' + a.sampleSeconds + '秒' : ' · 原创透明贴图');
    return { text: caption +
      (rows.length > 1 ? '\n更多结果请用“搜素材”加关键词。' : ''),
      image: { file: name, reference: true, model: 'clip-asset', prompt: a.label, sha256: qqDigest(buffer), clipAsset: { buffer, sound } } };
  } catch {
    signal.throwIfAborted();
    return { text: '素材暂不可用，请换一个编号或稍后再试。' };
  }
}
