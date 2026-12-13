'use client';
import { useEffect, useRef, useState } from 'react';
import { api, useResource } from './client';
import { SUI_BUTTON_CATEGORIES } from '../../core/suiButton';

type Task = { id: string; status: string; label: string; buttonText?: string; category?: string; remoteSubmissionStatus?: string; sourceUrl: string; sourceTitle?: string; sourceAuthor?: string; sourceLiveUrl?: string; sourceLiveTitle?: string; sourceDuration?: number; candidateStart?: number; candidateEnd?: number; sourceReviewNote?: string; audioDuration?: number; error?: string };
type Detail = { task: Task; source: boolean; audio: boolean; output: boolean; revision: string };
const labels: Record<string, string> = { awaiting_source_review: '待审核原视频', cut_queued: '正在切音频', awaiting_audio_review: '待审核切音频结果', approved: '已加入本机素材', rejected: '已退回', failed: '处理失败' };
const remoteLabels: Record<string, string> = { not_submitted: '尚未提交 Git 仓库', prepared: '已准备远程提交', submitted: '已提交 Git 仓库', failed: '远程提交失败' };
type CatalogVoice = { name: string; path: string; description: Record<string, string>; source?: { videoUrl?: string; liveUrl?: string; title?: string; author?: string } };
type CatalogGroup = { categoryName: string; categoryDescription: Record<string, string>; voiceList: CatalogVoice[]; count: number };
function SuiButtonCatalog() {
  const catalog = useResource<{ categories: CatalogGroup[] }>('/sui-buttons/catalog', 5000, true);
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('');
  const [durations, setDurations] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!selectedCategory && catalog.data?.categories[0]) {
      setSelectedCategory(catalog.data.categories[0].categoryName);
    }
  }, [catalog.data, selectedCategory]);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await api('/sui-buttons/catalog/actions', body, 'POST');
      setMessage(body.action === 'publish' ? '版本已发布。' : '按钮网站目录已更新。');
      catalog.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '按钮网站操作失败');
    } finally {
      setBusy(false);
    }
  }

  const group = catalog.data?.categories.find(item => item.categoryName === selectedCategory) || catalog.data?.categories[0];
  const audioUrl = (file: string) => `/api/admin/sui-buttons/catalog/asset?path=${encodeURIComponent(file)}`;
  const waveformUrl = (file: string) => `/api/admin/sui-buttons/catalog/waveform?path=${encodeURIComponent(file)}`;

  return (
    <div className="sui-button-catalog">
      {error && <div className="notice error" role="alert">{error}</div>}
      {message && <div className="notice" role="status">{message}</div>}
      <div className="toolbar">
        <p className="muted">按钮管理读取按钮网站 Git 仓库的全部分类和语音。删除、改组和发布会先在本机仓库执行，发布版本会推送到 master。</p>
        <button disabled={busy} onClick={() => void act({ action: 'publish', message: 'chore: update Sui button catalog' })}>发布版本</button>
      </div>
      <section className="inspector-section">
        <h3>新增分组</h3>
        <div className="form-grid">
          <label>分组键<input value={key} onChange={event => setKey(event.target.value)} placeholder="例如：eventVoice" /></label>
          <label>中文名称<input value={label} onChange={event => setLabel(event.target.value)} placeholder="例如：活动语音" /></label>
        </div>
        <button disabled={busy || !key.trim() || !label.trim()} onClick={() => void act({ action: 'add-group', key, label })}>新增分组</button>
      </section>
      <div className="catalog-category-tabs">
        {(catalog.data?.categories || []).map(item => (
          <button key={item.categoryName} className={item.categoryName === group?.categoryName ? 'selected' : ''} onClick={() => setSelectedCategory(item.categoryName)}>
            {item.categoryDescription['zh-CN'] || item.categoryName}<small>{item.count}</small>
          </button>
        ))}
      </div>
      {group && (
        <section className="inspector-section catalog-category">
          <div className="inspector-heading">
            <h3>{group.categoryDescription['zh-CN'] || group.categoryName}</h3>
            <span className="mono">{group.categoryName} · {group.count}</span>
            <button
              disabled={busy || group.count > 0}
              onClick={() => {
                if (window.confirm(`删除空分组“${group.categoryName}”？`)) {
                  void act({ action: 'remove-group', category: group.categoryName });
                }
              }}
            >删除分组</button>
          </div>
          <div className="catalog-voices">
            {group.voiceList.map(voice => {
              const id = `${group.categoryName}:${voice.path}`;
              return (
                <div className="catalog-voice" key={id}>
                  <div className="catalog-voice-main">
                    <strong>{voice.description['zh-CN'] || voice.name}</strong>
                    <small>{voice.name} · {voice.path}</small>
                    {voice.source?.videoUrl && <a href={voice.source.videoUrl} target="_blank" rel="noreferrer">来源视频</a>}
                    <img className="catalog-waveform" src={waveformUrl(voice.path)} alt="音频波形" loading="lazy" />
                    <audio
                      controls
                      preload="metadata"
                      src={audioUrl(voice.path)}
                      onLoadedMetadata={event => {
                        const duration = event.currentTarget.duration;
                        setDurations(previous => ({ ...previous, [id]: `${duration.toFixed(2)} 秒` }));
                      }}
                    />
                    <span className="catalog-duration">时长：{durations[id] || '读取中'}</span>
                  </div>
                  <details className="catalog-menu">
                    <summary aria-label={`管理${voice.name}`}>⋯</summary>
                    <div>
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`从本机仓库删除“${voice.name}”？`)) {
                            void act({ action: 'remove-voice', category: group.categoryName, name: voice.name });
                          }
                        }}
                      >删除按钮</button>
                    </div>
                  </details>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
export function SuiButtonReview() {
  const list = useResource<{ tasks: Task[] }>('/sui-buttons', 3000, true);
  const [selected, setSelected] = useState<string>();
  const [subtab, setSubtab] = useState<'queue' | 'catalog'>('queue');
  const detail = useResource<Detail>(selected ? `/sui-buttons/${selected}` : '/sui-buttons/none', 1500, !!selected);
  const [start, setStart] = useState('0'), [end, setEnd] = useState(''), [label, setLabel] = useState(''), [buttonText, setButtonText] = useState(''), [category, setCategory] = useState('suiShortVoice'), [note, setNote] = useState(''), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState('');
  const latestDetail = useRef<Detail>(); latestDetail.current = detail.data;
  const detailKey = detail.data ? `${selected || ''}:${detail.data.revision}` : '';
  const initializedDetailKey = useRef<string>();
  useEffect(() => {
    const task = latestDetail.current?.task;
    if (!task || !detailKey || initializedDetailKey.current === detailKey) return;
    initializedDetailKey.current = detailKey;
    setStart(String(task.candidateStart ?? 0)); setEnd(String(task.candidateEnd ?? task.sourceDuration ?? '')); setLabel(task.label);
    setButtonText(task.buttonText || task.label); setCategory(task.category || 'suiShortVoice'); setNote('');
  }, [detailKey]);
  async function action(actionName: string) {
    if (!detail.data) return;
    setBusy(true); setError(''); setMessage('');
    try {
      await api(`/sui-buttons/${detail.data.task.id}/actions`, { action: actionName, revision: detail.data.revision, start: Number(start), end: Number(end), label, buttonText, category, note }, 'POST');
      setMessage(actionName === 'approve-source' ? '原视频审核已提交，后台会准备切音频。' : actionName === 'approve-audio' ? '已提交加入按钮，等待后台完成。' : '已退回此任务。');
      detail.refresh(); list.refresh();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败'); }
    finally { setBusy(false); }
  }
  return <div className="sui-button-review">
    <div className="toolbar"><p className="muted">岁己按钮先审核原视频和音频，再审核按钮分类、按钮名称与网站显示文本。确认后自动写入按钮网站 Git 仓库并发布。</p><button onClick={list.refresh}>刷新</button></div>
    <div className="workspace-tabs"><button className={subtab === 'queue' ? 'selected' : ''} onClick={() => setSubtab('queue')}>审核队列</button><button className={subtab === 'catalog' ? 'selected' : ''} onClick={() => setSubtab('catalog')}>按钮管理</button></div>
    {error && <div className="notice error" role="alert">{error}</div>}{message && <div className="notice" role="status">{message}</div>}
    {subtab === 'catalog' ? <SuiButtonCatalog /> : <div className="review-layout"><div className="clip-browser"><div className="clip-list">{(list.data?.tasks || []).map(task => <button key={task.id} className={selected === task.id ? 'selected' : ''} onClick={() => setSelected(task.id)}><div className="clip-row-meta"><span>{task.id}</span><span>{labels[task.status] || task.status}</span></div><strong>{task.label}</strong><small>{task.sourceTitle || task.sourceUrl}</small></button>)}</div></div>
      <div className="review-inspector">{!detail.data ? <p className="empty">选择一个按钮任务。</p> : <>
        <div className="inspector-heading"><span className="mono">{detail.data.task.id}</span><button onClick={detail.refresh}>刷新</button></div><h2 className="clip-title">{detail.data.task.label}</h2><p className="muted">来源视频：<a href={detail.data.task.sourceUrl} target="_blank" rel="noreferrer">{detail.data.task.sourceTitle || detail.data.task.sourceUrl}</a></p>{detail.data.task.sourceLiveUrl && <p className="muted">来源直播：<a href={detail.data.task.sourceLiveUrl} target="_blank" rel="noreferrer">{detail.data.task.sourceLiveTitle || detail.data.task.sourceLiveUrl}</a></p>}{detail.data.task.status === 'approved' && <p className="muted">远程 Git 状态：{remoteLabels[detail.data.task.remoteSubmissionStatus || 'not_submitted']}</p>}
        {detail.data.source ? <video className="review-video" src={`/api/admin/sui-buttons/${detail.data.task.id}/assets/source`} controls preload="metadata" /> : <div className="media-empty">原视频尚未获取{['awaiting_source_review', 'failed'].includes(detail.data.task.status) && <button disabled={busy} onClick={() => void action('prepare-source')}>获取原视频</button>}</div>}
        {detail.data.task.status === 'awaiting_source_review' && <section className="inspector-section"><h3>原视频区间</h3><div className="form-grid"><label>起点（秒）<input value={start} onChange={event => setStart(event.target.value)} inputMode="decimal" /></label><label>终点（秒）<input value={end} onChange={event => setEnd(event.target.value)} inputMode="decimal" /></label></div><label>审核备注<textarea value={note} onChange={event => setNote(event.target.value)} rows={2} /></label><button className="primary" disabled={busy} onClick={() => void action('approve-source')}>审核原视频并切音频</button></section>}
        {detail.data.audio && <section className="inspector-section"><h3>切音频结果</h3><audio controls src={`/api/admin/sui-buttons/${detail.data.task.id}/assets/audio`} /><label>按钮名称<input value={label} onChange={event => setLabel(event.target.value)} /></label><label>网站显示文本<input value={buttonText} onChange={event => setButtonText(event.target.value)} maxLength={200} /></label><label>按钮分类<select value={category} onChange={event => setCategory(event.target.value)}>{SUI_BUTTON_CATEGORIES.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label><label>审核备注<textarea value={note} onChange={event => setNote(event.target.value)} rows={2} /></label>{detail.data.task.status === 'awaiting_audio_review' && <div className="button-row"><button className="primary" disabled={busy} onClick={() => void action('approve-audio')}>确认并加入岁己按钮</button><button disabled={busy} onClick={() => void action('reject')}>退回重做</button></div>}</section>}
      </>}</div></div>}
  </div>;
}
