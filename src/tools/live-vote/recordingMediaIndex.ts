import * as fs from 'fs/promises';
import * as path from 'path';
import { getProjectRoot } from '../../core/config/ProjectPaths';
import { LiveQuestionConfig, validateQuestionConfig } from '../../services/live-vote/questions/QuestionPolicy';
import { acquireIndexLock, atomicJson } from '../../services/live-vote/questions/SubtitleIndex';
import { readMedia } from '../../services/live-vote/questions/RecordingMedia';
import { loadMediaIndex, mediaIndexFile, MEDIA_INDEX_VERSION } from '../../services/live-vote/questions/RecordingMediaIndex';

/** Only this maintenance command writes snapshots. No tool accepts a path or triggers a rebuild. */
export async function indexMediaDurations(directory: string, room: string, roots: string[], signal: AbortSignal,
  now = Date.now()) {
  signal.throwIfAborted();
  const target = mediaIndexFile(directory, room);
  const release = await acquireIndexLock(path.dirname(target));
  try {
    const durations = await loadMediaIndex(directory, room, signal);
    const entries = new Map<string, number>();
    const result = await readMedia(roots, room, 0, now, signal, {
      durations, onDuration: (key, seconds) => entries.set(key, seconds), timeoutMs: 180000
    });
    signal.throwIfAborted();
    // A failed scan must not wipe an earlier snapshot when a drive is disconnected.
    const published = !result.truncated && !result.offline;
    if (published) await atomicJson(target, { version: MEDIA_INDEX_VERSION, room, entries: [...entries] });
    return { room, published, entries: entries.size, reused: result.cacheHits, skipped: result.skipped,
      offline: result.offline, limit: result.limit };
  } finally { await release(); }
}

export async function runMediaIndexer(args: string[], signal: AbortSignal) {
  let config = path.join(getProjectRoot(), 'data/runtime/live-vote.json');
  const selected = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) config = path.resolve(args[++i]);
    else if (args[i] === '--room' && /^[1-9]\d*$/u.test(args[i + 1] || '')) selected.add(args[++i]);
    else throw new Error('Usage: recordingMediaIndex [--config path] [--room id ...]');
  }
  const { questions } = JSON.parse((await fs.readFile(config, 'utf8')).replace(/^\uFEFF/u, '')) as { questions: LiveQuestionConfig };
  validateQuestionConfig(questions);
  if (!questions.enabled || !questions.lexical?.enabled) throw new Error('Recording index disabled');
  const rooms = selected.size ? [...selected] : Object.keys(questions.recordingRoots);
  if (rooms.some(room => !Object.hasOwn(questions.recordingRoots, room))) throw new Error('Room not configured');
  for (const room of rooms) {
    const started = Date.now();
    const summary = await indexMediaDurations(questions.lexical.directory, room, questions.recordingRoots[room], signal);
    console.info(JSON.stringify({ ...summary, elapsedMs: Date.now() - started }));
  }
}

if (require.main === module) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  runMediaIndexer(process.argv.slice(2), controller.signal).catch(() => {
    console.error('Media duration indexing failed. Check the configuration, recording roots and index writer lock.');
    process.exitCode = 1;
  });
}
