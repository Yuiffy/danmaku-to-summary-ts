'use client';
import { useEffect, useState } from 'react';
import { QwenView } from '../../core/admin/qwenCheck';
import { formatSubtitleTime } from '../../core/admin/subtitles';
import { api, useResource } from './client';

export function QwenCheck({ id, revision, disabled, seek }: {
  id: number; revision: string; disabled: boolean; seek?: (seconds: number) => void;
}) {
  const endpoint = '/clips/' + id + '/qwen-check';
  const [sending, setSending] = useState(false), [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const [polling, setPolling] = useState(false);
  const resource = useResource<QwenView>(endpoint, polling ? 4000 : 0, true);
  const data = resource.data?.revision === revision ? resource.data : undefined;
  const job = data?.job;
  const active = sending || job?.status === 'queued' || job?.status === 'running';
  useEffect(() => { setPolling(job?.status === 'queued' || job?.status === 'running'); }, [job?.status]);
  const rows = data?.rows || [], differences = rows.filter(r => r.different);
  async function start() {
    setSending(true); setError('');
    try { await api(endpoint, { revision }); resource.refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : '提交失败'); }
    finally { setSending(false); }
  }
  return <div className="qwen-check">
    <div className="section-heading">
      <button disabled={disabled || active} onClick={() => void start()}>
        {active ? job?.status === 'queued' ? '等待校对…' : '正在校对…' : rows.length ? '重新校对' : '用 Qwen 校对字幕'}
      </button>
      <span>本地识别 · 仅供对照，不修改字幕</span>
    </div>
    {(error || resource.error) && <p role="alert">{error || resource.error}</p>}
    {job && !active && job.status !== 'succeeded' && <p role="alert">{job.output || '校对中断，请重试'}</p>}
    {rows.length > 0 && <details open key={revision + rows.length}>
      <summary>{rows.length} 段中有 {differences.length} 段文字不同，忽略标点和空格</summary>
      <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} /> 显示相同段落</label>
      <div className="qwen-rows">{(all ? rows : differences).map(row => <div key={row.start}>
        <button disabled={!seek} onClick={() => seek?.(row.start)}>{formatSubtitleTime(row.start).slice(0,8)} – {formatSubtitleTime(row.end).slice(0,8)}{seek && ' · 回听'}</button>
        <p>原字幕　{row.text}</p><p><strong>Qwen　</strong>{row.heard || '未识别出文字'}</p>
      </div>)}</div>
    </details>}
  </div>;
}
