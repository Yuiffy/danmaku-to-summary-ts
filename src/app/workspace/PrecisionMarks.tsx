'use client';
import { useEffect, useRef, useState } from 'react';
import type { ClipDetail } from '../../core/admin/contracts';
import { api } from './client';
import styles from './PrecisionMarks.module.css';

function Bookmark({ filled = false }: { filled?: boolean }) {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill={filled ? 'currentColor' : 'none'}
    stroke="currentColor" strokeLinejoin="round" strokeWidth="1.5" aria-hidden="true">
    <path d="M3 2.8A1.3 1.3 0 0 1 4.3 1.5h7.4A1.3 1.3 0 0 1 13 2.8v11.7L8 11l-5 3.5Z" />
  </svg>;
}

export function PrecisionBadge({ marked }: { marked?: boolean }) {
  return <span className={styles.badge}>{marked ? <><Bookmark filled />待精切</> : '已出样'}</span>;
}

export function PrecisionFilter({ value, change, ids, previews }: {
  value: string; change: (filter: string) => void; ids: number[]; previews: number;
}) {
  const [copied, setCopied] = useState(''), [fallback, setFallback] = useState('');
  const instruction = '请把 Web 待精切清单中的 ' + ids.map(id => '#' + id).join('、') +
    ' 逐条做富素材精切。先用 npm run clips:marked 核对，跳过已撤销或版本变化的片子。按备注另出本地样片，保留原版，不投稿。仅在每条样片制作、复核完成后移出对应标记。';
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 2400);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try { await navigator.clipboard.writeText(instruction); setFallback(''); setCopied(instruction); }
    catch { setFallback(instruction); }
  }
  return <div className={styles.filter}>
    <div className="segmented" role="group" aria-label="精切标记筛选">
      {[['', '全部'], ['unmarked', '未标记'], ['marked', '待精切'],
        ...(previews || value === 'preview' ? [['preview', '已出样']] : [])].map(([key, label]) =>
        <button type="button" key={key} aria-pressed={value === key} className={value === key ? 'selected' : ''}
          onClick={() => change(key)}>{label}{key === 'marked' && <span className={styles.count}>{ids.length}</span>}
          {key === 'preview' && <span className={styles.count}>{previews}</span>}</button>)}
    </div>
    {ids.length > 0 && <button type="button" className={styles.copy} onClick={() => void copy()} aria-live="polite"
      title="复制全部待精切编号和要求，不受分页或筛选影响">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
        <rect x="5" y="5" width="9" height="9" rx="1.6" /><path d="M2 10V3.5Q2 2 3.5 2H10" />
      </svg>
      {copied === instruction ? '已复制精切指令' : '复制全部 ' + ids.length + ' 条给 Codex'}
    </button>}
    {fallback === instruction && <label className={styles.fallback}>请手动复制下方指令
      <textarea readOnly value={instruction} rows={4} onFocus={event => event.target.select()} />
    </label>}
  </div>;
}

export function usePrecisionMark(detail: ClipDetail | undefined, reload: () => void, refreshList: () => void) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const state = detail?.precision, mark = state?.mark;
  async function save(marked: boolean, note?: string) {
    if (pending.current || !detail || !state) return;
    pending.current = true;
    setSaving(true); setError('');
    try {
      await api('/clips/' + detail.clip.id + '/precision-mark', { marked, key: mark?.key ?? null,
        ...(marked ? { revision: detail.revision, note: note ?? mark?.note ?? '' } : {}) }, 'PUT');
    } catch (e) { setError((e as Error).message); }
    finally {
      pending.current = false; setSaving(false); reload(); refreshList();
    }
  }
  return { state, mark, saving, error, save, id: detail?.clip.id,
    showReason: detail?.category === 'clip' && !detail.parts.length && (detail.media || detail.clip.status === 'needs_review'),
    uploaded: detail?.clip.status === 'uploaded' };
}

type Controls = { edit: ReturnType<typeof usePrecisionMark>; disabled: boolean };

export function PrecisionToggle({ edit, disabled }: Controls) {
  const { mark, state, save } = edit;
  if (!mark && !state?.eligible) return null;
  return <button type="button" className={styles.toggle} aria-pressed={!!mark}
    disabled={disabled || edit.saving} onClick={() => void save(!mark)}>
    <Bookmark filled={!!mark} />{edit.saving ? '保存中…' : mark ? '取消精切标记' : '标记精切'}
  </button>;
}

export function PrecisionPanel({ edit, disabled, onPreview }: Controls & { onPreview: () => void }) {
  const { mark, state, save, error } = edit;
  const preview = state?.preview;
  const [note, setNote] = useState(mark?.note || '');
  if (!mark && !state?.eligible && !error && !preview && !(edit.showReason && state?.reason)) return null;
  return <div className={styles.panel}>
    {preview && <div className={styles.preview}>
      {preview.available ? <a target="_blank" rel="noopener noreferrer" onClick={onPreview}
        href={'/api/admin/clips/' + edit.id + '/assets/precision-preview?v=' + preview.key}>预览精切样片 ↗</a>
        : <span>精切样片已变更或不可用</span>}
      <span>{preview.stale ? '样片对应旧审核版本' : '样片单独保存'} · 本页投稿使用原版</span>
    </div>}
    <div className={styles.heading}>
      <PrecisionToggle edit={edit} disabled={disabled} />
      <span role="status">{!state?.eligible ? state?.reason : mark?.stale ? '素材或审核内容有变化，请看过新版后重新确认'
        : state.sourceWindow ? mark ? '已标记，按原片时间段精切。投稿前仍需核对' : '可直接从原片精切，无需先制作普通版'
        : !mark ? '加入待精切清单，稍后交给 Codex'
        : edit.uploaded ? '已加入待精切清单，保留已投稿原版' : '已加入待精切清单，普通版暂不投稿'}</span>
    </div>
    {mark && state?.eligible && <form className={styles.note} onSubmit={event => { event.preventDefault(); void save(true, note); }}>
      <input aria-label="精切备注" placeholder="精切备注（可选），例如保留最后的笑声" value={note}
        maxLength={500} disabled={disabled || edit.saving} onChange={event => setNote(event.target.value)} />
      <button disabled={disabled || edit.saving || !mark.stale && note.trim() === mark.note}>
        {mark.stale ? '确认新版' : note.trim() === mark.note && mark.note ? '已保存' : '保存备注'}
      </button>
    </form>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </div>;
}
