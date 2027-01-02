import * as fs from 'fs';
import * as path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { getProjectRoot } from '../../../../core/config/ProjectPaths';
import { srtToVtt } from '../../../../core/admin/subtitles';
import { isLocalAdminRequest } from '../../../../core/admin/httpAccess';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function forwardAdmin(request: NextRequest): Promise<Response> {
  const url = new URL(request.url);
  // NextURL normalizes loopback IPs to localhost; validate the original Host for Origin comparisons.
  if (!isLocalAdminRequest(request)) {
    return NextResponse.json({ error: '仅允许本机管理页面访问' }, { status: 403 });
  }
  const endpoint = url.pathname.slice('/api/admin'.length);
  const clipPreview = /^\/queues\/clips\/[a-zA-Z0-9_-]{1,120}\/videos\/[1-9]\d{0,2}\/[a-f0-9]{64}\/media$/u.test(endpoint);
  if (endpoint === '/ai-usage' && request.method !== 'GET') return NextResponse.json({ error: 'AI 用量仅可读取' }, { status: 405 });
  const aiVideo = /^\/queues\/ai-video(?:\/[a-f0-9]{64}\/media)?$/u.test(endpoint);
  if (aiVideo && !['GET', 'HEAD'].includes(request.method)) return NextResponse.json({ error: 'AI 视频队列仅可读取' }, { status: 405 });
  if (clipPreview && !['GET', 'HEAD'].includes(request.method)) return NextResponse.json({ error: '切片预览仅可读取' }, { status: 405 });
  if (endpoint === '/queues/clips' && request.method !== 'GET') return NextResponse.json({ error: '自动切片进度仅可读取' }, { status: 405 });
  const allowed = /^\/(health|ai-usage|title-stats|source-assets\/[a-f0-9]{64}|workflows\/actions|questions\/(rooms|ask|search)|configs(?:\/(production|default|live-vote|secrets|generation-modes))?|clips(?:\/[1-9]\d{0,8}(?:\/titles(?:\/(generate|selection|exposure))?|\/actions|\/feedback|\/qwen-check|\/song-review|\/cover-preview|\/source-playback|\/assets\/(media|preview|cover|subtitles|preview-subtitles|media-subtitles|source-preview))?)?|sui-buttons(?:\/(?:catalog(?:\/(actions|asset|waveform))?|sui-button-\d+(?:\/assets\/(source|audio|output)|\/actions)?))?|peer-coverage\/history|manual\/(actions|mcq-\d+(?:\/assets\/(media|cover))?)|jobs|queues(?:\/(actions|status|asr(?:\/history)?))?|reminders|delayed-tasks(?:\/[a-zA-Z0-9-]+)?)$/u;
  const campaignCandidate = /^\/campaign-candidates(?:\/[a-f0-9]{64}(?:\/source-playback|\/assets\/source-preview|\/feedback|\/actions)?)?$/u.test(endpoint);
  const qqImage = /^\/qq-records\/[1-9]\d{0,24}\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}\/image$/u.test(endpoint);
  const qqChat = endpoint === '/qq-chat';
  const qqKnowledge = /^\/qq-knowledge(?:\/[a-z0-9][a-z0-9._-]{1,100})?$/u.test(endpoint);
  const precisionMark = /^\/clips\/[1-9]\d{0,8}\/precision-mark$/u.test(endpoint);
  const precisionPreview = /^\/clips\/[1-9]\d{0,8}\/assets\/precision-(?:preview|cover)$/u.test(endpoint);
  if (precisionPreview && !['GET', 'HEAD'].includes(request.method)) return NextResponse.json({ error: '精切样片仅可预览' }, { status: 405 });
  if (precisionMark && request.method !== 'PUT') return NextResponse.json({ error: '精切标记仅支持 PUT' }, { status: 405 });
  if (!allowed.test(endpoint) && endpoint !== '/queues/clips' && endpoint !== '/bilibili/login' && endpoint !== '/comment-replies' && endpoint !== '/comment-feedback' && endpoint !== '/qq-records' && !qqImage && !qqChat && !qqKnowledge && !campaignCandidate && !clipPreview && !aiVideo && !precisionMark && !precisionPreview) return NextResponse.json({ error: '管理接口不存在' }, { status: 404 });
  if ((endpoint === '/qq-records' || qqImage) && request.method !== 'GET') return NextResponse.json({ error: 'QQ 记录仅可读取' }, { status: 405 });
  if (qqChat && !['GET', 'DELETE'].includes(request.method)) return NextResponse.json({ error: 'QQ 群聊归档方法无效' }, { status: 405 });
  if (qqKnowledge && !['GET', 'PUT', 'DELETE'].includes(request.method)) return NextResponse.json({ error: 'QQ 知识库接口方法无效' }, { status: 405 });
  if (campaignCandidate && (endpoint.endsWith('/actions') ? request.method !== 'POST' : !['GET', 'HEAD'].includes(request.method))) return NextResponse.json({ error: '活动候选接口方法无效' }, { status: 405 });
  if (endpoint === '/comment-replies' && request.method !== 'GET') return NextResponse.json({ error: '评论记录仅可读取' }, { status: 405 });
  if (endpoint === '/comment-feedback' && request.method !== 'GET') return NextResponse.json({ error: '视频反馈仅可读取' }, { status: 405 });
  if (endpoint === '/queues/status' && request.method !== 'GET') return NextResponse.json({ error: '投稿进度仅可读取' }, { status: 405 });
  if ((endpoint === '/queues/asr' || endpoint === '/queues/asr/history') && request.method !== 'GET') return NextResponse.json({ error: '字幕队列仅可读取' }, { status: 405 });
  let body: string | undefined;
  if (!['GET', 'HEAD'].includes(request.method)) {
    body = await request.text();
    if (Buffer.byteLength(body) > (endpoint === '/bilibili/login' ? 65536 : 1024 * 1024)) return NextResponse.json({ error: '请求内容过大' }, { status: 413 });
    try { if (body) JSON.parse(body); } catch { return NextResponse.json({ error: '请求 JSON 无效' }, { status: 400 }); }
  }
  try {
    const delayed = endpoint.startsWith('/delayed-tasks');
    const base = new URL(delayed ? process.env.WEBHOOK_BASE_URL || 'http://127.0.0.1:12523' : process.env.ADMIN_BASE_URL || 'http://127.0.0.1:15127');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.protocol !== 'http:' || base.username || base.password) throw new Error('Invalid service URL');
    const target = delayed ? (endpoint === '/delayed-tasks' ? request.method === 'GET' ? '/api/delayed-reply/tasks' : '/api/delayed-reply' : endpoint.replace('/delayed-tasks/', '/api/delayed-reply/tasks/')) : endpoint;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (!delayed) {
      const tokenFile = process.env.ADMIN_TOKEN_FILE || path.join(getProjectRoot(), 'data/runtime/admin/access-token');
      headers.Authorization = `Bearer ${fs.readFileSync(tokenFile, 'utf8').trim()}`;
    }
    const range = request.headers.get('range'); if (range) headers.Range = range;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), endpoint.startsWith('/questions/') || endpoint.endsWith('/source-playback') || endpoint.endsWith('/cover-preview') ? 100_000 : 30_000);
    let upstream: Response;
    try {
      upstream = await fetch(new URL(target + url.search, base), { method: request.method, cache: 'no-store',
        signal: AbortSignal.any([request.signal, controller.signal]), headers, ...(body ? { body } : {}) });
    } finally { clearTimeout(timer); }
    const mediaResponse = /\/source-assets\/[a-f0-9]{64}$/u.test(endpoint) || /\/assets\/source-preview(?:$|\?)/u.test(endpoint) || /\/assets\/(?:media|preview)$/u.test(endpoint);
    const responseHeaders: Record<string, string> = { 'Cache-Control': mediaResponse ? 'private, max-age=3600' : 'no-store', 'X-Content-Type-Options': 'nosniff' };
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(key); if (value) responseHeaders[key] = value;
    }
    if (upstream.ok && /\/assets\/(preview-|media-)?subtitles$/u.test(endpoint)) {
      delete responseHeaders['content-length']; responseHeaders['content-type'] = 'text/vtt; charset=utf-8';
      return new Response(srtToVtt(await upstream.text()), { status: upstream.status, headers: responseHeaders });
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return NextResponse.json({ error: endpoint.startsWith('/delayed-tasks') ? 'Webhook 服务未连接' : '管理服务未连接，请启动 npm run admin:dev' }, { status: 502 });
  }
}
export const GET = forwardAdmin;
export const HEAD = forwardAdmin;
export const POST = forwardAdmin;
export const PUT = forwardAdmin;
export const DELETE = forwardAdmin;
