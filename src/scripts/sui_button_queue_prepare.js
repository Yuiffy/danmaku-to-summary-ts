'use strict';
const fs = require('fs'); const path = require('path'); const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '../..'); const queuePath = path.join(root, 'data/runtime/sui_button_queue.json');
const read = () => JSON.parse(fs.readFileSync(queuePath, 'utf8')); const write = q => { const tmp = `${queuePath}.${process.pid}.tmp`; fs.writeFileSync(tmp, `${JSON.stringify(q, null, 2)}\n`, 'utf8'); fs.renameSync(tmp, queuePath); };
const id = process.argv[process.argv.indexOf('--id') + 1];
try { const q = read(), task = q.tasks.find(row => row.id === id); if (!task) throw new Error('按钮任务不存在');
  fs.mkdirSync(path.dirname(task.sourceVideoPath), { recursive: true });
  const r = spawnSync('python', ['src/scripts/bilibili_download.py', '--url', task.sourceUrl, '--output', task.sourceVideoPath, '--anonymous'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error((r.stderr || '原视频获取失败').trim());
  const result = JSON.parse(r.stdout.trim()); task.canonicalUrl = result.url; task.sourceDuration = Number(result.durationSeconds) || undefined; task.updatedAt = new Date().toISOString(); delete task.error; write(q); console.log(JSON.stringify({ id, sourceDuration: task.sourceDuration }));
} catch (error) {
  try { const q = read(), task = id && q.tasks.find(row => row.id === id); if (task) { task.status = 'failed'; task.error = String(error.message || error).slice(0, 1000); task.updatedAt = new Date().toISOString(); write(q); } } catch { /* preserve the original failure */ }
  console.error(error.message || error); process.exitCode = 1;
}
