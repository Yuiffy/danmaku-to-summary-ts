import * as path from 'path';
import { QUESTION_TOOLS } from './QuestionAgent';
import { QUESTION_TOOL_NAMES } from './QuestionTools';
import { createQuestionReadFactory } from './QuestionReadTools';
import { PublicSearchEvidence, PUBLIC_TOOL_NAMES } from './PublicSearchTools';
import { QuestionRuntime } from './EvidenceQuery';
import { createQQKnowledge } from '../../qqbot/QQKnowledge';
import { createQQAnswerer } from '../../qqbot/QQAgent';
import { COMMENT_TOOL_LIMITS, CommentReplyConfig } from '../../bilibili/comment-replies/CommentPolicy';
import { createCommentAnswerer } from '../../bilibili/comment-replies/CommentAgent';

const runtime: QuestionRuntime = { questions: { enabled: true, providerConfigPath: path.resolve('unused.json'),
  lexical: { enabled: true, directory: path.resolve('unused-index') }, recordingRoots: { '100': [path.resolve('100_主播')] } } };
const config = { roomId: '100', collaborationRooms: [] };
const request = { key: 'private-test', user: 'user', scope: 'group' as const, targetId: 'group', msgId: 'message', text: '最新的公开公告是什么', createdAt: Date.now() };
const settings = { url: 'https://provider.invalid', apiKey: 'private-model-key' };
const web = { search: jest.fn(async () => [{ title: '官方公告', url: 'https://example.com/notice', snippet: '公开公告内容：已发布新功能', summary: '详情见https://example.com/notice', siteName: '官方', publishedAt: null }]),
  read: jest.fn(async () => ({ title: '公告正文', content: '功能已开放。' })) };
const publicSearch = () => new PublicSearchEvidence(jest.fn(), undefined, web);
const response = (message: unknown, finish_reason = 'stop') => ({ ok: true, json: async () => ({ choices: [{ message, finish_reason }] }) });
const call = (name: string, args: unknown) => ({ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('QQ and comment sessions expose the shared read-only inventory and isolate public evidence between questions', async () => {
  const qq = createQQKnowledge(runtime, config, publicSearch)(request, new AbortController().signal);
  const comment = createQuestionReadFactory(runtime, config, publicSearch)(request, new AbortController().signal);
  const names = QUESTION_TOOLS.map(tool => tool.function.name);
  expect([...names].sort()).toEqual([...QUESTION_TOOL_NAMES].sort());
  expect(qq.tools.map(tool => tool.name)).toEqual(names);
  expect(comment.tools.map(tool => tool.name)).toEqual(names);
  expect(qq.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([...PUBLIC_TOOL_NAMES, 'read_live_overview', 'search_recordings']));
  expect(qq.tools.some(tool => /send|publish|shell/u.test(tool.name))).toBe(false);
  const result = await qq.tools.find(tool => tool.name === 'search_web')!.execute({ query: '官方公告' });
  expect(result).toMatchObject({ hits: [{ evidenceId: 'pub1' }] });
  await expect(comment.tools.find(tool => tool.name === 'read_web_page')!.execute({ evidenceId: 'pub1' })).rejects.toThrow('Unknown');
  await qq.close(); await comment.close();
});

test('QQ answers public facts with valid shared citations instead of stripping web evidence', async () => {
  const knowledge = createQQKnowledge(runtime, config, publicSearch);
  const transport = jest.fn().mockResolvedValueOnce(response({ tool_calls: [call('search_web', { query: '官方公告' })] }, 'tool_calls'))
    .mockResolvedValueOnce(response({ content: JSON.stringify({ answer: '据官方公告，新功能已经开放，发布日期未标明。', basis: 'evidence', evidenceIds: ['pub1'] }) }));
  await expect(createQQAnswerer(settings, knowledge, transport as any)(request, new AbortController().signal)).resolves.toContain('新功能');
  expect(transport.mock.calls[1][1].body).toContain('公开公告内容');
});

test('comment model can search public facts through the same tools and closes the per-question session', async () => {
  const factory = createQuestionReadFactory(runtime, config, publicSearch), session = factory(request, new AbortController().signal);
  const close = jest.spyOn(session, 'close');
  const transport = jest.fn().mockResolvedValueOnce(response({ tool_calls: [call('search_web', { query: '官方公告' })] }, 'tool_calls'))
    .mockResolvedValueOnce(response({ content: '据官方公告，新功能已开放，发布日期未标明。' }));
  const event = { key: '1:2:3', uid: '123', oid: '2', type: 1, root: '3', parent: '3', text: request.text, createdAt: request.createdAt };
  const answerer = createCommentAnswerer(settings, transport as any, undefined, undefined, undefined, () => ({ questions: session }));
  await expect(answerer(event.text, new AbortController().signal, event)).resolves.toMatchObject({ reply: expect.stringContaining('新功能') });
  expect(close).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[1][1].body).toContain('公开公告内容');
});

const socialConfig: CommentReplyConfig = { botUid: '1', unlimitedUids: [], credentialConfigPath: '', providerConfigPath: '',
  dailyTokenBudget: 100000, maxQueue: 10, maxUserQueue: 2, pollIntervalMs: 30000, agentTools: true };

test('the full shared catalogue leaves room for captions, then a video and project read within one reservation', async () => {
  const text = '@鹿饼Shikamochi 来学一下', signal = new AbortController().signal;
  const event = { key: '1:2:3', uid: '123', oid: '2', type: 1, root: '3', parent: '3', text, createdAt: Date.parse('2026-01-01T18:00Z') };
  const questions = createQuestionReadFactory(runtime, config, publicSearch)(event, signal);
  const transport = jest.fn()
    .mockResolvedValueOnce(response({ tool_calls: [call('read_current_video', { focus: '如何取帧' })] }, 'tool_calls'))
    .mockResolvedValueOnce(response({ tool_calls: [{ ...call('read_project', { sourceIds: ['guide'] }), id: 'call_2' }] }, 'tool_calls'))
    .mockResolvedValueOnce(response({ content: '可以验证场景变化选帧对短镜头的召回率。' }));
  const projects = { catalog: [{ id: 'guide', label: '功能说明', kind: 'guide' as const }],
    read: jest.fn(async () => [{ source: 'guide', label: '功能说明', kind: 'guide' as const, text: '项目已有字幕审核', revision: 'abc123' }]) };
  const video = async () => ({ title: '画面选帧', description: '按场景选帧', publishedAt: event.createdAt,
    transcript: { partial: false, language: 'zh', cues: [{ at: 30, text: '根据场景变化调整采样' }] } });
  const context = async () => ({ coverage: 'available' as const, anchorDay: '2025-12-20', clues: [], video: {
    title: '画面选帧', description: '', content: 'subtitles' as const,
    excerpts: Array.from({ length: 30 }, (_, i) => ({ at: i, text: '初始字幕介绍选帧方案' + i })) } });
  const answerer = createCommentAnswerer(settings, transport, context, undefined, undefined, () => ({ questions, projects, video }));
  const result = await answerer(text, signal, event);
  expect(result).toMatchObject({ reply: expect.stringContaining('召回率') });
  const bodies = transport.mock.calls.map(([, options]) => JSON.parse(options.body));
  expect(bodies[0].messages[0].content).toContain('2026-01-02');
  expect(bodies[0].messages[1].content).toContain('初始字幕');
  expect(bodies[0].messages[1].content).toContain('2025-12-20');
  expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual(expect.arrayContaining(['search_web', 'recording_metrics', 'read_current_video']));
  expect(bodies[1].tools.map((t: any) => t.function.name)).toContain('read_project');
  expect(bodies[2].tool_choice).toBe('none');
  expect(bodies[2].tools).toBeUndefined();
  expect(JSON.stringify(bodies[2].messages)).toContain('根据场景变化调整采样');
  expect(JSON.stringify(bodies[2].messages)).toContain('项目已有字幕审核');
  const charge = bodies.reduce((sum, body) => sum + Buffer.byteLength(JSON.stringify(body)) + body.max_tokens + 256, 0);
  expect(charge).toBeLessThanOrEqual(COMMENT_TOOL_LIMITS.tokenReservation);
  expect(result).toMatchObject({ tokens: charge });
});

test('a dynamic post remains visible even with all recording and public tool instructions', async () => {
  const text = '@鹿饼Shikamochi 动态里说了什么', signal = new AbortController().signal;
  const event = { key: '17:2:3', uid: '123', oid: '2', type: 17, root: '3', parent: '3', text, createdAt: request.createdAt };
  const questions = createQuestionReadFactory(runtime, config, publicSearch)(event, signal);
  const social = { config: socialConfig, hotComments: async () => [],
    dynamic: async () => ({ author: '作者', text: '周六直播联动通知', publishedAt: event.createdAt }) };
  const transport = jest.fn().mockResolvedValueOnce(response({ content: '动态预告了周六的联动。' }));
  await createCommentAnswerer(settings, transport, undefined, social, undefined, () => ({ questions }))(text, signal, event);
  expect(JSON.parse(transport.mock.calls[0][1].body).messages[1].content).toContain('周六直播联动通知');
});
