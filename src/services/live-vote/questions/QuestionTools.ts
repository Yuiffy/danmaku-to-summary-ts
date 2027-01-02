import { metricTool } from './RecordingMetrics';
import type { QuestionEvidence } from './RecordingEvidence';
import { parseStats, statsDescription } from './RecordingStats';
import { QuestionSource } from './QuestionPolicy';
import { PUBLIC_SEARCH_TOOLS, PUBLIC_TOOL_NAMES } from './PublicSearchTools';

export const QUESTION_TOOL_NAMES = ['read_live_overview', 'search_recordings', 'read_context', 'read_recent', 'read_recording_openings', 'read_recording_calendar', 'recording_stats', 'recording_metrics', 'list_recordings', 'read_recordings', 'aggregate_evidence', ...PUBLIC_TOOL_NAMES] as const;
export type QuestionToolName = typeof QUESTION_TOOL_NAMES[number];
export function isQuestionToolName(name: unknown): name is QuestionToolName {
  return typeof name === 'string' && (QUESTION_TOOL_NAMES as readonly string[]).includes(name);
}
export const BROWSE_TOOLS = [
  { type: 'function', function: { name: 'recording_stats', strict: true, description: statsDescription,
    parameters: { type: 'object', additionalProperties: false, properties: {
      fromDate: { type: 'string' }, toDate: { type: 'string' }, kind: { type: 'string', enum: ['subtitle', 'danmaku', 'speech_reactions'] },
      terms: { type: 'array', items: { type: 'string' }, maxItems: 5 }, gapSeconds: { type: 'integer', minimum: 0, maximum: 300 }
    }, required: ['fromDate', 'toDate', 'kind', 'terms', 'gapSeconds'] } } },
  metricTool,
  { type: 'function', function: { name: 'read_live_overview', strict: true,
    description: '游戏进度、追番观影、饮食购物、推荐、节目联动预告优先查此工具。读取直播概述、晚安、漫画及可选memory。date=null取最新概述和跨场相关记忆，指定日按北京时间筛事件或预告目标日。memory.date是证据日期，targetDay是计划日期，tentative未确定，预告不能证明到场。区分概述日期和最新已见录制日期。仅供概括，不证明原话、说话者或完整历史；细节及历史事件继续查原录播。',
    parameters: { type: 'object', additionalProperties: false, properties: { date: { type: ['string', 'null'] } }, required: ['date'] } } },
  { type: 'function', function: { name: 'read_recording_calendar', strict: true,
    description: '按日期批量查看字幕与弹幕录制资料分布，用于核对轮休、开播节奏。fromDate/toDate含首尾最多31天，返回每天星期与去重录制数、可精读ID；不读取全文。dayBoundaryHour定义一天起点0至12点，夜播可取6将凌晨续录归入前一天；这是观察口径，不证明真实开播日。无资料不等于未开播/休息，未来日期尚未发生。结合常识规律和近期原文锚点推算，区分观众说法与主播安排。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      fromDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, toDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      dayBoundaryHour: { type: 'integer', minimum: 0, maximum: 12 }
    }, required: ['fromDate', 'toDate', 'dayBoundaryHour'] } } },
  { type: 'function', function: { name: 'read_recording_openings', strict: true,
    description: '批量读取多天原录播的开场字幕与时间点，用于开场/OP等待统计。fromDate/toDate为北京时间日期（含首尾，至多31天，可跨月）；一次读取最多8份的前endSeconds秒，先跨日期取样再补同日其他录制，归档副本按录制时钟去重。每条带引用ID与录像偏移，recordingStartedAt是录制起点而非真实开播；不同录制时钟仍可能是断线续录，需按原文排除。nextOffset翻下一批，nextCueOffset用read_recordings在相同时间范围续读。无字幕日期不等于未开播。每批总条数不超过384，统计前选各独立场次最早可辨开口，排除歌词/播放音频。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      fromDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, toDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      offset: { type: 'integer', minimum: 0, maximum: 10000 }, limit: { type: 'integer', minimum: 1, maximum: 8 },
      endSeconds: { type: 'number', minimum: 1, maximum: 3600 }, cuesPerRecording: { type: 'integer', minimum: 1, maximum: 80 }
    }, required: ['fromDate', 'toDate', 'offset', 'limit', 'endSeconds', 'cuesPerRecording'] } } },
  { type: 'function', function: { name: 'list_recordings', strict: true,
    description: '按日期分页列出资料，附录制/场次ID与少量字幕。collection选择原录播、精选摘要、切片；preview=head读开头，sample均匀抽样全文，none只列目录。适合探索近期内容、多场比较、寻找趣事；最多32份、每份12条。只返回目录可见资料，不证明完整开播历史。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      collection: { type: 'string', enum: ['recordings', 'highlights', 'clips'] }, kind: { type: 'string', enum: ['all', 'subtitle', 'danmaku'] },
      date: { type: ['string', 'null'], description: '仅YYYY、YYYY-MM、YYYY-MM-DD或null，不接受日期区间或数组。近N天可按月份列目录并筛选返回日期，跨月时分别列出。' }, offset: { type: 'integer', minimum: 0, maximum: 10000 }, limit: { type: 'integer', minimum: 1, maximum: 32 },
      preview: { type: 'string', enum: ['none', 'head', 'sample'] }, cuesPerRecording: { type: 'integer', minimum: 1, maximum: 12 }
    }, required: ['collection', 'kind', 'date', 'offset', 'limit', 'preview', 'cuesPerRecording'] } } },
  { type: 'function', function: { name: 'read_recordings', strict: true,
    description: '批量顺序读取已列出的recordingId或已引用evidenceId所属资料。按资料内秒数范围、行偏移、条数分页，可读开头、任意中段或续读。保持日期、场次/分段和时间基准；最多32份且总条数不超过384。只接受本问题已返回的ID。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      recordingIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 },
      startSeconds: { type: 'number', minimum: 0, maximum: 604800 }, endSeconds: { type: ['number', 'null'] },
      offset: { type: 'integer', minimum: 0, maximum: 100000 }, limitPerRecording: { type: 'integer', minimum: 1, maximum: 80 }
    }, required: ['recordingIds', 'startSeconds', 'endSeconds', 'offset', 'limitPerRecording'] } } },
  { type: 'function', function: { name: 'aggregate_evidence', strict: true,
    description: '对已返回证据的时间偏移做确定性统计：数量、总和、均值、中位数、最小/最大值，可按房间或日期分组。只计算所选样本；不能证明字幕说话者、实际开播起点或未读取资料。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      evidenceIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64 },
      groupBy: { type: 'string', enum: ['all', 'room', 'date'] }
    }, required: ['evidenceIds', 'groupBy'] } } }
];

// Single catalogue for the live agent and the read-only QQ/comment adapters.
export const RECORDING_QUESTION_TOOLS = [
  {
    type: 'function', function: {
      name: 'search_recordings', strict: true,
      description: '只读搜索限定直播间资料。collection选择原录播recordings、精选摘要highlights、切片字幕clips。terms只搜索正文；titleTerms只在recordings按录播标题筛选场次，1至3个备选片段OR匹配，null不限定标题。query是本步语义检索问题；关键词命中但答非所问时填入具体query补充语义召回，null优先关键词。withinEvidenceId只接受原录播证据ID，锁定该录播及分段；从highlight/clip查原录播时必须设null，用主题词及date定位。date为年份、年月、日期或null。limited表示覆盖受限。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          terms: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
          kind: { type: 'string', enum: ['all', 'subtitle', 'danmaku'] },
          date: { type: ['string', 'null'] },
          query: { type: ['string', 'null'], maxLength: 120 },
          withinEvidenceId: { type: ['string', 'null'] },
          collection: { type: 'string', enum: ['recordings', 'highlights', 'clips'] },
          titleTerms: { type: ['array', 'null'], items: { type: 'string', minLength: 1, maxLength: 40 }, minItems: 1, maxItems: 3 }
        }, required: ['terms', 'kind', 'date', 'query', 'withinEvidenceId', 'collection', 'titleTerms']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'read_context', strict: true, description: '扩展已返回evidenceId前后90秒内最多21条字幕或弹幕，每条都有可引用ID，核对上下文和归属。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { evidenceId: { type: 'string' } }, required: ['evidenceId']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'read_recent', strict: true,
      description: '读取本次选定直播间当前仍在录制的一场最近5或10分钟的字幕和观众弹幕，返回字幕延迟和覆盖限制。总结刚才/现在/最近内容时优先使用，无需关键词。',
      parameters: { type: 'object', additionalProperties: false,
        properties: { minutes: { type: 'integer', enum: [5, 10] } }, required: ['minutes'] }
    }
  },
  ...BROWSE_TOOLS
];
export const QUESTION_TOOLS = [...RECORDING_QUESTION_TOOLS, ...PUBLIC_SEARCH_TOOLS];

/** Narrow the live planner to this measurement. No room IDs, paths or viewer filters are model inputs. */
export function debutStatsTool(date: string) {
  return { type: 'function', function: { name: 'recording_stats', strict: true,
    description: '统计本房和指定晚新人首播发言观众交集及首播弹幕前三。无法确认潜水观看或先后顺序。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: ['debut_audience'] }, date: { type: 'string', enum: [date] }
    }, required: ['kind', 'date'] } } };
}

/** Called only for a model-selected recording_stats operation. Room scope belongs to the corpus. */
export async function readRecordingStats(evidence: Pick<QuestionEvidence, 'stats' | 'speechReactions'>,
  args: unknown, askedAt: number) {
  const input = args as { kind?: string };
  if (input?.kind !== 'speech_reactions') {
    if (!evidence.stats) throw new Error('Recording stats unavailable');
    const data = await evidence.stats(args);
    return data && typeof data === 'object' && 'rooms' in data ? { kind: 'recording-stats', ...data } : data;
  }
  // Reuse the same strict keys, dates and 31-day budget as other archive counts.
  const { fromDate, toDate, terms, gapSeconds } = parseStats({ ...input, kind: 'danmaku' });
  const today = new Date(askedAt + 8 * 3600000).toISOString().slice(0, 10);
  if (terms.length || gapSeconds !== 30 || toDate > today) throw new Error('Invalid reaction parameters');
  const days = (Date.parse(toDate) - Date.parse(fromDate)) / 86400000 + 1;
  const summary = await evidence.speechReactions?.({ fromDate, toDate, days });
  if (!summary) throw new Error('Speech reactions unavailable in this room');
  return { kind: 'speech_reactions', fromDate, toDate, gapSeconds, ...summary, limited: true,
    notice: 'alerts为弹幕明确提醒条数，groups为同录制相邻30秒内合并组数，checked为有前25秒字幕可核对的组数，paired为疑似匹配组数。仅为观众反应线索，不证明本人说过或实际次数。' };
}

export function aggregateEvidence(args: unknown, citation: (id: string) => QuestionSource | undefined): unknown {
  const input = args as { evidenceIds: string[]; groupBy: string };
  if (!input || Object.keys(input).sort().join(',') !== 'evidenceIds,groupBy' ||
      !['all', 'room', 'date'].includes(input.groupBy) || !Array.isArray(input.evidenceIds) || !input.evidenceIds.length ||
      input.evidenceIds.length > 64 || new Set(input.evidenceIds).size !== input.evidenceIds.length) throw new Error('Invalid evidence aggregation');
  const groups = new Map<string, Array<{ id: string; seconds: number }>>();
  const kinds = new Set<string>();
  for (const id of input.evidenceIds) {
    const source = typeof id === 'string' ? citation(id) : undefined;
    const match = source && !['gift-catalog', 'public-search', 'live-overview'].includes(source.kind) && /^(\d{2,}):(\d{2}):(\d{2})$/u.exec(source.time);
    if (!source || !match) throw new Error('Unknown timed evidence');
    kinds.add(source.kind);
    const key = input.groupBy === 'room' ? source.roomId || 'current' : input.groupBy === 'date' ? source.date || 'unknown' : 'all';
    const values = groups.get(key) || [];
    values.push({ id, seconds: Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) }); groups.set(key, values);
  }
  if (kinds.size > 1) throw new Error('Incompatible evidence time bases');
  return { groups: [...groups].map(([key, values]) => {
    const sorted = values.map(item => item.seconds).sort((a, b) => a - b), sumSeconds = sorted.reduce((sum, value) => sum + value, 0);
    return { key, evidenceIds: values.map(item => item.id), count: values.length, sumSeconds, meanSeconds: sumSeconds / values.length,
      medianSeconds: (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2,
      minSeconds: sorted[0], maxSeconds: sorted.at(-1) };
  }), notice: '仅统计选定证据的资料内时间偏移；样本数不等于直播总场次，不同时间基准不可混合。' };
}
