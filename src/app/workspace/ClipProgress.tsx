'use client';
import { useState } from 'react';
import { ClipProgressItem, ClipProgressStatus, clipStages } from '../../core/admin/clipProgress';
import { api, dateText, statusText, useResource } from './client';
import { ProgressPanel } from './ProgressPanel';

function stageText(task: ClipProgressItem): string {
  if (task.status === 'interrupted') return '处理进程待确认，等待队列恢复';
  if (task.status === 'retry_wait') return `等待重试：${dateText(task.nextAttemptAt)}`;
  if (task.status === 'pending') return task.lane === 'archive' ? '等待归档' : '等待开始选材';
  if (task.status === 'done') return '本场切片流程已结束';
  if (task.status === 'failed') return '自动重试已用尽，需检查运行记录';
  const index = task.steps?.indexOf(task.stage || '') ?? -1;
  return task.stage ? `${index >= 0 ? `第 ${index + 1}/${task.steps!.length} 步 · ` : ''}${clipStages[task.stage]}` : '已开始，等待阶段记录';
}
function videoText(task: ClipProgressItem): string {
  const videos = task.videos;
  if (!videos) return task.lane === 'archive' ? '正在归档长视频' : '视频数量待选材完成后确定';
  const approved = videos.items.filter(item => item.finalReview === 'passed').length;
  const queued = videos.items.filter(item => ['queued', 'uploading', 'uploaded'].includes(item.delivery || '')).length;
  const registered = videos.items.filter(item => item.uploadId).length;
  const outcome = videos.automatic === false ? `已登记 ${registered} 条` : `终审通过 ${approved} 条 · 已入队 ${queued} 条`;
  return `初版处理 ${videos.processed}/${videos.total} · 已生成 ${videos.rendered} 条 · ${outcome}`;
}
function duration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
}
function activityText(task: ClipProgressItem, observedAt: string): string {
  const step = task.activity;
  if (!step) return '等待阶段进展';
  const progress = step.frame ? ` ${step.frame}/${step.total}` : '';
  const elapsed = step.startedAt ? '已用 ' + duration(Date.parse(observedAt) - Date.parse(step.startedAt)) : '';
  const media = step.mediaMs && '已处理 ' + duration(Math.min(step.mediaMs, step.mediaDurationMs ?? Infinity))
    + (step.mediaDurationMs ? ' / ' + duration(step.mediaDurationMs) : '');
  return [step.index && `视频 ${step.index}`, step.label + progress, media, step.speed && step.speed + '×',
    step.waitReason, elapsed].filter(Boolean).join(' · ');
}
function usageText({ usage: u }: ClipProgressItem) {
  if (!u) return '';
  const tokens = (n: number | null) => n == null ? '未知' : n.toLocaleString('en-US');
  const amount = u.knownEstimatedUsd.toFixed(u.knownEstimatedUsd < .01 ? 6 : 4);
  return [`AI ${u.requests} 次`, `${u.unknownUsageRequests ? '已知' : ''}输入 ${tokens(u.promptTokens)} / 输出 ${tokens(u.completionTokens)} token`,
    !!u.cachedTokens && `缓存命中 ${tokens(u.cachedTokens)}`, u.requests > u.unknownCostRequests && `按标价约 $${amount}`,
    !!u.unknownCostRequests && `${u.unknownCostRequests} 次费用未知`].filter(Boolean).join(' · ');
}
function PhaseDetails({ task, observedAt }: { task: ClipProgressItem; observedAt: string }) {
  const step = task.activity;
  const details = [
    task.enqueuedAt && `入队已过 ${duration(Date.parse(observedAt) - Date.parse(task.enqueuedAt))}`,
    step?.stageStartedAt && `本阶段 ${duration(Date.parse(observedAt) - Date.parse(step.stageStartedAt))}`,
    !!step?.waitingForAi && `${step.waitingForAi} 路等待 AI`,
    !!step?.aiFinished && `已处理 ${step.aiFinished} 个 AI 步骤`,
    usageText(task),
    !!step?.asrWaitMs && `等待语音识别累计 ${duration(step.asrWaitMs)}`
  ].filter(Boolean);
  return details.length ? <p className="muted clip-timing">{details.join(' · ')}</p> : null;
}
const deliveryLabels = { review: '已登记待处理', queued: '已入投稿队列', uploading: '投稿中', uploaded: '已投稿', failed: '投稿失败', unknown: '入队回执待确认', duplicate: '重复投稿已拦截' };
const videoStates = { waiting: '等待审核或制作', rendering: '制作中', rendered: '已生成', needs_review: '切前暂缓，待复核', failed: '制作失败' };
const editions = { initial: '初版', ordinary: '普通成片', highlight_first: '重点前置版', precision: '精切版' };
function VideoResults({ task }: { task: ClipProgressItem }) {
  const [selected, setSelected] = useState<number>(), [error, setError] = useState(false);
  const active = task.videos?.items.find(item => item.index === selected && item.previewKey);
  return <>
    <div className="clip-video-list">{task.videos?.items.map(item => <div className="clip-video-item" key={item.index}>
      <div><b>视频 {item.index}/{task.videos!.total}{item.title ? ` · ${item.title}` : ''}</b>
        <small>{item.state === 'rendered' && item.edition ? editions[item.edition] : videoStates[item.state]}{item.review ? ` · 质量复核${item.review === 'passed' ? '通过' : item.review === 'pending' ? '中' : '待处理'}` : ''}{item.state === 'rendered' && task.videos?.automatic !== false ? ` · 投稿审核${item.finalReview === 'passed' ? '通过' : item.finalReview === 'failed' ? '待处理' : item.finalReview === 'pending' ? '中' : '待完成'}` : ''}{item.uploadId && ` · #${item.uploadId} ${item.delivery ? deliveryLabels[item.delivery] : '已登记'}`}{item.issue ? ` · ${item.issue}` : ''}</small></div>
      {item.previewKey && <button aria-label={`预览视频 ${item.index}`} aria-pressed={selected === item.index} onClick={() => { setSelected(item.index); setError(false); }}>预览{item.edition === 'initial' ? '初版' : '成片'}</button>}
    </div>)}</div>
    {active && <div className="clip-intermediate-preview"><div><b>视频 {active.index} · {active.title || '中途成果'}</b><button onClick={() => setSelected(undefined)}>关闭预览</button></div>
      <video key={`${task.id}-${active.previewKey}`} controls playsInline preload="metadata" aria-label={`视频 ${active.index} 中途成果预览`} src={`/api/admin/queues/clips/${encodeURIComponent(task.id)}/videos/${active.index}/${active.previewKey}/media`} onError={() => setError(true)} />
      {error && <p role="alert">视频可能正在更新版本，请刷新进度后重新打开预览。</p>}
      <p className="muted">生成一条即可先看一条；后续精切、修正会更新此处版本，投稿审核状态单独显示。</p>
    </div>}
  </>;
}
function since(value: string | undefined, observedAt: string): string {
  if (!value) return '时间待记录';
  const minutes = Math.max(0, Math.floor((Date.parse(observedAt) - Date.parse(value)) / 60000));
  return (minutes < 1 ? '不足 1 分钟' : minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`) + '前';
}
export function ClipProgress() {
  const [retrying, setRetrying] = useState(''), [retryError, setRetryError] = useState('');
  const resource = useResource<ClipProgressStatus>('/queues/clips', 5000, true), status = resource.data;
  if (!status) return <section className="upload-global clip-progress" aria-label="自动切片进度"><p>{resource.error ? `自动切片进度读取失败：${resource.error}` : '正在读取自动切片进度…'}</p>{resource.error && <button onClick={resource.refresh}>重新读取</button>}</section>;
  const current = status.queue.find(task => task.status === 'processing') || status.queue.find(task => task.status === 'interrupted');
  const registered = current?.videos?.items.filter(item => item.uploadId).length || 0;
  const reviewed = current?.videos?.items.filter(item => item.state === 'rendered' && (item.finalReview === 'passed' || item.finalReview === 'failed')).length || 0;
  const parallel = status.queue.filter(task => task !== current && task.status === 'processing');
  const next = status.queue.find(task => task.status === 'pending' || task.status === 'retry_wait');
  async function retry(task: ClipProgressItem) {
    setRetrying(task.id); setRetryError('');
    try { await api(`/queues/clips/${encodeURIComponent(task.id)}/retry`, {}); resource.refresh(); }
    catch (error) { setRetryError(error instanceof Error ? error.message : '手动重试失败'); }
    finally { setRetrying(''); }
  }
  return <ProgressPanel title="自动切片进度" className="clip-progress" state={status.activeJobs ? '正在制作' : current ? '等待恢复' : status.queuedJobs ? '等待处理' : '当前无切片任务'}
    summary={<>{current && <>{current.streamerName} · {stageText(current)}{current.activity && ` · ${activityText(current, status.observedAt)}`}{current.videos && ` · 已生成 ${current.videos.rendered} 条 · 已登记 ${registered} 条`}{current.stale ? ' · 记录较旧' : ''}</>}<span>{parallel.length > 0 && `另有 ${parallel.length} 场并行处理 · `}等待 {status.queuedJobs} 场</span></>}
    onRefresh={resource.refresh} notice={<>
    {resource.error && <p className="upload-stale" role="alert">刷新失败，以下为 {dateText(status.observedAt)} 的旧状态：{resource.error}</p>}
    {status.unreadableJobs > 0 && <p className="upload-stale" role="alert">有 {status.unreadableJobs} 条任务记录暂不可读，队列统计可能不完整。</p>}
    {retryError && <p className="upload-stale" role="alert">{retryError}</p>}
    </>}>
    <dl className="upload-metrics clip-progress-metrics">
      <div><dt>当前场次</dt><dd>{current?.streamerName || '暂无'}</dd><small title={current?.title}>{current?.title || '自动选材、制作与审核在此显示'}</small></div>
      <div><dt>处理阶段</dt><dd>{current ? stageText(current) : '—'}</dd><small className="clip-activity">{current ? activityText(current, status.observedAt) : '等待阶段进展'}{current?.stale ? ' · 记录较旧' : ''}</small></div>
      <div><dt>排队等待</dt><dd><strong>{status.queuedJobs}</strong> 场</dd><small>下一场：{next?.streamerName || '暂无'}</small></div>
      <div><dt>最近进展</dt><dd>{current ? since(current.activity?.at || current.updatedAt, status.observedAt) : '—'}</dd><small>{status.worker === 'online' ? '后台进程在线' : status.worker === 'offline' ? '后台进程未在线' : '后台进程状态待确认'}</small></div>
    </dl>
    {current && <PhaseDetails task={current} observedAt={status.observedAt} />}
    {parallel.map(task => <div className="clip-parallel" key={task.id}><b>{task.lane === 'archive' ? '并行归档' : '并行制作'} · {task.streamerName}</b> {stageText(task)}{task.activity && ` · ${activityText(task, status.observedAt)}`}{task.stale && ' · 记录较旧'}
      {task.usage && <p className="muted">{usageText(task)}</p>}{task.videos && <details><summary>{videoText(task)}</summary><VideoResults task={task} /></details>}</div>)}
    {current?.videos && <div className="clip-video-progress">
      <p className="clip-outcome"><strong>{videoText(current)}</strong></p>
      <div className="clip-counts">
        <label>初版处理 {current.videos.processed}/{current.videos.total}<progress max={current.videos.total} value={current.videos.processed} /></label>
        {current.videos.automatic === false ? <label>登记进度 {registered}/{current.videos.total}<progress max={current.videos.total} value={registered} /></label> : current.videos.rendered > 0 && <label>已完成终审 {reviewed}/{current.videos.rendered}
          <progress max={current.videos.rendered} value={reviewed} /></label>}
      </div>
      <p className="muted">切前暂缓 {current.videos.needsReview} 条 · 制作失败 {current.videos.failed} 条 · 制作方式已确认 {current.videos.refined} 条。{current.videos.automatic === false ? '本场只登记供审核。' : '终审按已生成视频计数。入队状态来自切片回执，实时进度请看投稿队列。'}</p>
      <VideoResults key={current.id} task={current} />
    </div>}
    {current && <div className="clip-stage-list" aria-label="本场已完成的阶段">{current.completedStages.map(stage => <span key={stage}>✓ {clipStages[stage]}</span>)}<span className="clip-stage-current">{stageText(current)}</span></div>}
    {status.latestOutput && status.latestOutput.id !== current?.id && <details className="upload-expanded"><summary>最近生成 · {status.latestOutput.streamerName} · {status.latestOutput.videos?.items.filter(item => item.previewKey).length} 条可预览</summary><p className="muted">{status.latestOutput.title}</p><VideoResults key={status.latestOutput.id} task={status.latestOutput} /></details>}
    <details className="upload-expanded"><summary>查看自动切片排队与近期结果</summary>
      <div className="table-scroll"><table><thead><tr><th>主播 / 场次</th><th>状态 / 阶段</th><th>最近进展</th><th>入队时间</th></tr></thead><tbody>{[...status.queue, ...status.recent].map(task => <tr key={task.id}>
        <td><b>{task.streamerName}</b><p>{task.title}</p><small>直播间 {task.roomId}</small></td>
        <td><span className={`status status-${task.status}`}>{statusText(task.status)}</span><p>{stageText(task)}</p>{task.attempts > 0 && <small>已失败 {task.attempts} 次</small>}</td>
        <td>{task.videos ? videoText(task) : task.activity?.label || '暂无详细进展'}{task.videos && task.activity && task.status === 'processing' && <small>{activityText(task, status.observedAt)}</small>}{task.usage && <small>{usageText(task)}</small>}{task.error && <small className="upload-stale">错误：{task.error}</small>}{task.warning && <small className="upload-stale">{task.warning}</small>}<small>{dateText(task.activity?.at || task.updatedAt)}{task.stale && task.status === 'processing' ? ' · 记录较旧' : ''}</small>{!task.progressAvailable && <small>阶段记录暂不可读</small>}{!task.logAvailable && <small>详细运行记录暂不可读</small>}{task.retryable && <button disabled={retrying === task.id} onClick={() => void retry(task)}>{retrying === task.id ? '正在重试…' : '手动重试'}</button>}{task.videos && task.id !== current?.id && <details><summary>逐条查看成果</summary><VideoResults task={task} /></details>}</td>
        <td>{dateText(task.enqueuedAt)}</td>
      </tr>)}</tbody></table>{!status.queue.length && !status.recent.length && <div className="empty">暂无自动切片记录</div>}</div>
      <p className="muted">每 5 秒刷新；近期结果按队列记录更新时间取 3 条已结束任务。选材、制作、审核耗时不同，当前按实际阶段展示。流程结束后，投稿进度请查看投稿队列。读取于 {dateText(status.observedAt)}。</p>
    </details>
  </ProgressPanel>;
}
