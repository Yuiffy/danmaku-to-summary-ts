import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { AdminError, atomicJson } from './AdminFiles';

interface CatalogVoice { name: string; path: string; description: Record<string, string>; source?: Record<string, unknown> }
interface CatalogGroup { categoryName: string; categoryDescription: Record<string, string>; voiceList: CatalogVoice[] }
interface Catalog { voices: CatalogGroup[] }

const emptyDescription = (value: string) => ({ 'zh-CN': value, 'zh-TW': value, 'en-US': value, 'ja-JP': value, 'ms-MY': value });

export class AdminSuiButtonCatalog {
  constructor(private readonly repoRoot: string, private readonly waveformRoot = path.resolve('data/runtime/admin/sui-button-waveforms')) {}
  private catalogPath() { return path.join(this.repoRoot, 'src/voices.json'); }
  private read(): Catalog {
    if (!fs.existsSync(this.catalogPath())) throw new AdminError('按钮网站仓库尚未准备好', 503);
    const value = JSON.parse(fs.readFileSync(this.catalogPath(), 'utf8')) as Catalog;
    if (!value || !Array.isArray(value.voices)) throw new AdminError('按钮网站分类文件无效', 500);
    return value;
  }
  private save(catalog: Catalog) { atomicJson(this.catalogPath(), catalog); }
  private git(args: string[]): string {
    const result = spawnSync('git', args, { cwd: this.repoRoot, encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new AdminError((result.stderr || result.stdout || 'Git 操作失败').trim(), 502);
    return String(result.stdout || '').trim();
  }
  view() {
    const catalog = this.read();
    return { repoRoot: this.repoRoot, categories: catalog.voices.map(group => ({ ...group, count: group.voiceList.length })) };
  }
  addGroup(input: any) {
    const key = String(input?.key || '').trim(), label = String(input?.label || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,60}$/u.test(key) || !label || label.length > 80) throw new AdminError('分类名称无效');
    const catalog = this.read();
    if (catalog.voices.some(group => group.categoryName === key)) throw new AdminError('分类已存在', 409);
    catalog.voices.push({ categoryName: key, categoryDescription: emptyDescription(label), voiceList: [] }); this.save(catalog); return this.view();
  }
  removeGroup(keyValue: unknown) {
    const key = String(keyValue || ''), catalog = this.read(), index = catalog.voices.findIndex(group => group.categoryName === key);
    if (index < 0) throw new AdminError('分类不存在', 404);
    if (catalog.voices[index].voiceList.length) throw new AdminError('分类仍有按钮，请先移除按钮', 409);
    catalog.voices.splice(index, 1); this.save(catalog); return this.view();
  }
  removeVoice(categoryValue: unknown, nameValue: unknown) {
    const category = String(categoryValue || ''), name = String(nameValue || ''), catalog = this.read();
    const group = catalog.voices.find(item => item.categoryName === category); if (!group) throw new AdminError('分类不存在', 404);
    const index = group.voiceList.findIndex(item => item.name === name); if (index < 0) throw new AdminError('按钮不存在', 404);
    const [voice] = group.voiceList.splice(index, 1), file = path.resolve(this.repoRoot, 'public/voices', voice.path);
    if (!file.startsWith(`${path.resolve(this.repoRoot, 'public/voices')}${path.sep}`)) throw new AdminError('按钮文件路径无效', 400);
    if (fs.existsSync(file)) fs.rmSync(file); this.save(catalog); return this.view();
  }
  asset(fileValue: unknown) {
    const fileName = String(fileValue || ''), root = path.resolve(this.repoRoot, 'public/voices'), file = path.resolve(root, fileName);
    if (!fileName || !file.startsWith(`${root}${path.sep}`) || !fs.existsSync(file)) throw new AdminError('按钮音频不存在', 404);
    return file;
  }
  waveform(fileValue: unknown, ffmpegPath = 'ffmpeg') {
    const audio = this.asset(fileValue); fs.mkdirSync(this.waveformRoot, { recursive: true });
    const key = createHash('sha256').update(audio).digest('hex'), target = path.join(this.waveformRoot, `${key}.png`);
    if (!fs.existsSync(target)) {
      const result = spawnSync(ffmpegPath, ['-y', '-hide_banner', '-loglevel', 'error', '-i', audio, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=900x140:colors=0x4d806c', '-frames:v', '1', target], { encoding: 'utf8', windowsHide: true });
      if (result.status !== 0 || !fs.existsSync(target)) throw new AdminError('按钮波形生成失败', 502);
    }
    return target;
  }
  publish(messageValue: unknown) {
    const message = String(messageValue || '更新按钮网站').trim().slice(0, 200) || '更新按钮网站';
    const status = this.git(['status', '--porcelain']); if (!status) throw new AdminError('当前没有待发布的按钮网站改动', 409);
    this.git(['add', 'src/voices.json', 'public/voices']); this.git(['commit', '-m', message]); this.git(['push', 'origin', 'master']);
    const commit = this.git(['rev-parse', 'HEAD']); return { commit, url: `https://github.com/Yuiffy/suiji-sui-button/commit/${commit}` };
  }
  repoRootPath() { return this.repoRoot; }
}
