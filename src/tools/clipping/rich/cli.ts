/** Offline Codex workbench. No publication/queue entry point or model provider. */
import { parseArgs } from 'node:util';
import { read, newFolder, put } from './files';
import { contextPadding, openTask, prepare, selectTickets } from './packet';
import { project, timeline } from './timeline';
import { inspectFrames } from './board';
import { search } from './assets';
import { checkPlan, preparePlan, render } from './delivery';
import { audit } from './audit';

const usage = [
  'npm run --silent clips:rich -- <command> [options]',
  'prepare (--id N [--key KEY] [--before 秒] [--after 秒] | --snapshot marks.json [--only N,N]) --out temp/<批次>',
  'open --task <任务目录>                                  复核当前标记和原片版本',
  'assets --query 关键词 --out temp/<新目录> [--manifest 文件]   仅本地，按关键词取前 20 项',
  'project --task 目录 --script 导演稿.json --out temp/<新目录>   将原片留段投到成片时轴',
  'frames  --task 目录 --script 导演稿.json --out temp/<新目录>   看原始分镜图后才可确认',
  'plan    --task 目录 --script 导演稿.json --frames 目录 --seen 回执 [--manifest 文件]',
  'render  同 plan，另加 --workspace 受管工作区名 --cover 封面.jpg --out 新成片目录 [--fps 60]',
  'audit   --task 目录 --input 单条成片目录 --out temp/<新目录>   双版完整解码、原音与导出复核',
  '只制作独立预览。无自动选段、标记完成、登记、上传或覆盖操作。操作手册见 docs/rich-editing.md'
].join('\n');
const common = ['task', 'script'],
  plan = [...common, 'frames', 'seen', 'manifest'];
const fields: Record<string, string[]> = {
  prepare: ['id', 'key', 'snapshot', 'only', 'before', 'after', 'out'],
  open: ['task'],
  assets: ['query', 'out', 'manifest'],
  project: [...common, 'out'],
  frames: [...common, 'out'],
  plan,
  render: [...plan, 'workspace', 'cover', 'out', 'fps'],
  audit: ['task', 'input', 'out']
};

export function options(args: string[]) {
  const [name, ...rest] = args;
  if (!Object.hasOwn(fields, name)) throw Error(usage);
  const { values, tokens } = parseArgs({
    args: rest,
    tokens: true,
    options: Object.fromEntries(fields[name].map((k) => [k, { type: 'string' as const }]))
  });
  const v = values as Record<string, string>;
  if (tokens.length !== Object.keys(v).length || Object.values(v).some((s) => !s.trim()))
    throw Error('参数重复或为空');
  if (name === 'prepare') {
    if (
      !!v.id === !!v.snapshot ||
      (v.snapshot && (v.key || v.before || v.after)) ||
      [v.before, v.after].some(n => n && !/^[1-9]\d*$/u.test(n)) ||
      (v.id && v.only) ||
      (v.id && !/^[1-9]\d{0,8}$/u.test(v.id)) ||
      (v.key && !/^[a-f0-9-]{36}$/u.test(v.key)) ||
      (v.only && !/^[1-9]\d{0,8}(,[1-9]\d{0,8})*$/u.test(v.only))
    )
      throw Error(usage);
  }
  for (const key of fields[name]) {
    if (!v[key] && !['id', 'key', 'snapshot', 'only', 'before', 'after', 'fps', 'manifest'].includes(key)) throw Error('缺少 --' + key);
  }
  return { name, v };
}

export async function command(args: string[]) {
  if (!args.length || (args.length === 1 && args[0] === '--help')) return usage;
  const { name, v } = options(args);
  if (name === 'prepare')
    return prepare(
      v.snapshot
        ? selectTickets(read(v.snapshot), v.only?.split(',').map(Number))
        : [{
            id: Number(v.id), key: v.key,
            padding: v.before || v.after ? contextPadding(Number(v.before ?? 30), Number(v.after ?? 60)) : undefined
          }],
      v.out
    );
  if (name === 'assets') return search(v.query, v.out, v.manifest);
  const base = { task: v.task, script: v.script, frames: v.frames, seen: v.seen, manifest: v.manifest };
  if (name === 'plan') return checkPlan(await preparePlan(base));
  if (name === 'render')
    return render({ ...base, workspace: v.workspace, cover: v.cover, out: v.out, fps: Number(v.fps ?? 60) });
  const task = await openTask(v.task);
  if (name === 'open') return task.summary;
  if (name === 'audit') return audit(task.e, v.input, newFolder(v.out));
  const script = read(v.script);
  if (name === 'frames') return inspectFrames(task, script, newFolder(v.out));
  const projection = project(task.e, timeline(task.e, script));
  const out = newFolder(v.out);
  put(out, 'project.json', projection);
  return {
    out,
    duration: projection.duration,
    cues: projection.cues.length,
    checkBoundaries: projection.checkBoundaries,
    uploadAuthorized: false
  };
}

if (require.main === module) {
  // Keep stdout parseable, including when FFmpeg emits resource telemetry.
  console.log = console.error;
  command(process.argv.slice(2))
    .then((r) => {
      process.stdout.write((typeof r === 'string' ? r : JSON.stringify(r)) + '\n');
      if (
        typeof r === 'object' &&
        (('status' in r && r.status === 'needs_review') || ('ready' in r && 'total' in r && r.ready !== r.total))
      )
        process.exitCode = 2;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
