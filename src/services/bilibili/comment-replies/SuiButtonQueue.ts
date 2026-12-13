import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_SUI_LIVE_URL, SuiButtonTask, defaultButtonCategory, defaultButtonLabel, defaultButtonText, parseSuiButtonRequest, sourceUrlForComment } from '../../../core/suiButton';
import { getProjectRoot } from '../../../core/config/ProjectPaths';

const root = getProjectRoot();
const queuePath = path.join(root, 'data/runtime/sui_button_queue.json');
const workspaceRoot = path.resolve(process.env.SUI_BUTTON_WORKSPACE_ROOT || 'D:/files/videos/DDTV录播/25788785_岁己SUI/_workspaces/sui-buttons');
const read = () => fs.existsSync(queuePath) ? JSON.parse(fs.readFileSync(queuePath, 'utf8')) : { version: 1, nextId: 1, tasks: [] };
const save = (value: any) => { fs.mkdirSync(path.dirname(queuePath), { recursive: true }); const tmp = `${queuePath}.${process.pid}.tmp`; fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8'); fs.renameSync(tmp, queuePath); };

export function queueSuiButtonFromComment(event: { key: string; uid: string; oid: string; type: number; authorName?: string; text: string }): SuiButtonTask | undefined {
  const request = parseSuiButtonRequest(event.text), sourceUrl = sourceUrlForComment(event.oid, event.type);
  if (!request || !sourceUrl) return undefined;
  const queue = read(), id = `sui-button-${String(queue.nextId++).padStart(5, '0')}`, now = new Date().toISOString();
  const sourceDir = path.join(workspaceRoot, id); fs.mkdirSync(sourceDir, { recursive: true });
  const task: SuiButtonTask = { id, status: 'awaiting_source_review', createdAt: now, updatedAt: now, sourceUrl,
    sourceVideoPath: path.join(sourceDir, 'source.mp4'), label: request.label || defaultButtonLabel(), category: defaultButtonCategory(), buttonText: defaultButtonText(request.label), sourceLiveUrl: DEFAULT_SUI_LIVE_URL, sourceLiveTitle: '岁己直播间', requestOrigin: 'comment', commentKey: event.key,
    requestedBy: { uid: event.uid, ...(event.authorName ? { name: event.authorName } : {}) } };
  queue.tasks.push(task); save(queue); return task;
}

export function buttonQueueReply(task: SuiButtonTask): string {
  return `收到啦，已把这个视频加入岁己按钮审核（${task.id}）。先在 Web 审核原视频区间，确认后才会切音频，再审核切音频结果。`;
}
