'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const queuePath = path.join(root, 'data/runtime/sui_button_queue.json');
const outputRoot = process.env.SUI_BUTTON_OUTPUT_ROOT || 'D:/files/videos/剪映输出/岁己按钮音声输出';
const remoteRepoRoot = process.env.SUI_BUTTON_REPO_ROOT || 'D:/workspace/external/suiji-sui-button';
const remoteRepoUrl = process.env.SUI_BUTTON_REPO_URL || 'https://github.com/Yuiffy/suiji-sui-button.git';
const categories = new Set(['2025小岁', 'suiShortVoice', 'daily languages', 'excited loud', 'specialWow', 'fishGaming', 'fishGaming 3D mic P1', 'fishGaming 3D mic P2', 'fishGaming 3D mic P3', 'suiSong', 'suiLongVoice', 'bad words']);
const now = () => new Date().toISOString();
const read = () => fs.existsSync(queuePath) ? JSON.parse(fs.readFileSync(queuePath, 'utf8')) : { version: 1, nextId: 1, tasks: [] };
const write = value => { fs.mkdirSync(path.dirname(queuePath), { recursive: true }); const tmp = `${queuePath}.${process.pid}.tmp`; fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8'); fs.renameSync(tmp, queuePath); };
const option = (args, key) => { const index = args.indexOf(`--${key}`); return index < 0 ? undefined : args[index + 1]; };
const taskFor = (queue, id) => { const task = queue.tasks.find(row => row.id === id); if (!task) throw new Error(`按钮任务不存在: ${id}`); return task; };
const safeName = value => String(value || '岁己按钮音声').replace(/[<>:"/\\|?*\u0000-\u001f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 80) || '岁己按钮音声';
const run = (args) => { const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8', windowsHide: true }); if (result.status !== 0) throw new Error((result.stderr || 'ffmpeg 失败').trim()); };
const runGit = (args) => { const result = spawnSync('git', args, { cwd: remoteRepoRoot, encoding: 'utf8', windowsHide: true }); if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'Git 操作失败').trim()); return String(result.stdout || '').trim(); };

function remoteSource(task) {
  return task.sourceMetadata || { videoUrl: task.canonicalUrl || task.sourceUrl, liveUrl: task.sourceLiveUrl, liveTitle: task.sourceLiveTitle,
    title: task.sourceTitle, author: task.sourceAuthor, start: task.candidateStart, end: task.candidateEnd };
}

function publishRemote(task) {
  if (!fs.existsSync(path.join(remoteRepoRoot, '.git'))) throw new Error(`按钮网站仓库不存在: ${remoteRepoRoot}`);
  const remote = runGit(['config', '--get', 'remote.origin.url']);
  if (!remote || !remote.includes('Yuiffy/suiji-sui-button')) throw new Error(`按钮网站仓库远程地址不匹配，期望 ${remoteRepoUrl}`);
  if (runGit(['status', '--porcelain'])) throw new Error('按钮网站仓库有未提交改动，请先处理后再自动发布');
  runGit(['checkout', 'master']); runGit(['pull', '--ff-only', 'origin', 'master']);
  const fileName = `${safeName(task.label)}-${task.id}.MP3`, source = task.outputPath;
  if (!source || !fs.existsSync(source)) throw new Error('按钮音频文件不存在，无法发布到远程仓库');
  const target = path.join(remoteRepoRoot, 'public/voices', fileName); fs.copyFileSync(source, target);
  const catalogPath = path.join(remoteRepoRoot, 'src/voices.json'), catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const group = catalog.voices.find(item => item.categoryName === task.category); if (!group) throw new Error(`按钮分类不存在: ${task.category}`);
  if (group.voiceList.some(item => item.path === fileName)) throw new Error(`按钮文件已存在: ${fileName}`);
  group.voiceList.push({ name: task.label, path: fileName, description: { 'zh-CN': task.buttonText || task.label, 'zh-TW': task.buttonText || task.label,
    'en-US': task.buttonText || task.label, 'ja-JP': task.buttonText || task.label, 'ms-MY': task.buttonText || task.label }, source: remoteSource(task) });
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  runGit(['add', 'src/voices.json', `public/voices/${fileName}`]); runGit(['commit', '-m', `feat: add Sui button ${task.label}`]); runGit(['push', 'origin', 'master']);
  const commit = runGit(['rev-parse', 'HEAD']); return { commit, url: `https://github.com/Yuiffy/suiji-sui-button/commit/${commit}`, fileName };
}

function cut(id, start, end) {
  const queue = read(), task = taskFor(queue, id);
  if (!task.sourceVideoPath || !fs.existsSync(task.sourceVideoPath)) throw new Error('原视频文件不存在，请先获取原视频');
  const left = Number(start), right = Number(end);
  if (!Number.isFinite(left) || !Number.isFinite(right) || left < 0 || right <= left || right - left > 300) throw new Error('按钮音频区间无效');
  const workspace = path.join(path.dirname(task.sourceVideoPath), 'button-review');
  fs.mkdirSync(workspace, { recursive: true });
  const audio = path.join(workspace, `${task.id}.mp3`);
  run(['-ss', String(left), '-t', String(right - left), '-i', task.sourceVideoPath, '-vn', '-map', '0:a:0', '-c:a', 'libmp3lame', '-q:a', '2', '-y', audio]);
  task.candidateStart = left; task.candidateEnd = right; task.audioPath = audio; task.audioDuration = right - left;
  task.status = 'awaiting_audio_review'; task.updatedAt = now(); delete task.error; write(queue);
  console.log(JSON.stringify({ id, audioPath: audio, duration: task.audioDuration }));
}

function approve(id, label, note, category, buttonText, args) {
  const queue = read(), task = taskFor(queue, id);
  if (task.status !== 'awaiting_audio_review' || !task.audioPath || !fs.existsSync(task.audioPath)) throw new Error('按钮音频尚未准备好');
  const selectedCategory = category || task.category || 'suiShortVoice';
  if (!categories.has(selectedCategory)) throw new Error('按钮分类无效');
  const selectedText = String(buttonText || task.buttonText || label || task.label || '岁己按钮音声').trim().slice(0, 200);
  const target = path.join(outputRoot, `${safeName(label || task.label)}.MP3`);
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.copyFileSync(task.audioPath, target);
  task.label = safeName(label || task.label); task.buttonText = selectedText; task.category = selectedCategory; task.outputPath = target; task.audioReviewedAt = now(); task.audioReviewNote = note || '';
  task.sourceMetadata = { videoUrl: task.canonicalUrl || task.sourceUrl, liveUrl: task.sourceLiveUrl, liveTitle: task.sourceLiveTitle,
    title: task.sourceTitle, author: task.sourceAuthor, start: task.candidateStart, end: task.candidateEnd };
  task.remoteSubmissionStatus = 'not_submitted'; task.status = 'approved'; task.updatedAt = now(); write(queue);
  if (option(args, 'no-remote') !== '1') {
    try { const published = publishRemote(task); task.remoteSubmissionStatus = 'submitted'; task.remoteSubmissionUrl = published.url; task.remoteSubmittedAt = now(); task.updatedAt = now(); write(queue); console.log(JSON.stringify({ id, outputPath: target, remote: published })); }
    catch (error) { task.remoteSubmissionStatus = 'failed'; task.error = String(error.message || error).slice(0, 1000); task.updatedAt = now(); write(queue); throw error; }
  } else console.log(JSON.stringify({ id, outputPath: target, remote: 'skipped' }));
}

function reject(id, note) {
  const queue = read(), task = taskFor(queue, id); task.status = 'rejected'; task.error = String(note || '人工退回').slice(0, 1000); task.updatedAt = now(); write(queue); console.log(JSON.stringify({ id, status: task.status }));
}

const args = process.argv.slice(2), command = args[0], id = option(args, 'id');
try {
  if (command === 'cut') cut(id, option(args, 'start'), option(args, 'end'));
  else if (command === 'approve') approve(id, option(args, 'label'), option(args, 'note'), option(args, 'category'), option(args, 'button-text'), args);
  else if (command === 'reject') reject(id, option(args, 'note'));
  else throw new Error('usage: sui_button_queue.js cut|approve|reject --id <id>');
} catch (error) {
  try { const queue = read(), task = id && queue.tasks.find(row => row.id === id); if (task) { if (task.status !== 'approved') task.status = 'failed'; task.error = String(error.message || error).slice(0, 1000); task.updatedAt = now(); write(queue); } } catch { /* preserve the original failure */ }
  console.error(error.message || error); process.exitCode = 1;
}

module.exports = { read, write, cut, approve, reject, queuePath, outputRoot };
