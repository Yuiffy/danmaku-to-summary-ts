'use client';
import { useState } from 'react';
import { SongReview, SongReviewReason, songReviewReasons } from '../../core/admin/songReview';
import { api } from './client';

export function SongReviewControl({ id, part, review, disabled, onSaved }: {
  id: number; part: number; review: SongReview; disabled: boolean; onSaved: () => void;
}) {
  const [reasons, setReasons] = useState(review.reasons);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save(excluded: boolean) {
    setSaving(true);
    setError('');
    try {
      await api(`/clips/${id}/song-review`, { part, revision: review.revision, excluded, reasons }, 'PUT');
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存审核失败');
    } finally {
      setSaving(false);
    }
  }
  return <details className="inspector-section">
    <summary>{review.excluded ? `P${part} 已标记为不是唱歌` : `P${part} 这段不是唱歌`}</summary>
    <fieldset disabled={disabled || saving}>
      <legend>排除原因（可多选）</legend>
      {(Object.keys(songReviewReasons) as SongReviewReason[]).map(reason => <label className="check-label" key={reason}>
        <input type="checkbox" checked={reasons.includes(reason)} onChange={event => {
          const checked = event.target.checked;
          setReasons(current => checked ? [...current, reason] : current.filter(value => value !== reason));
        }} />{songReviewReasons[reason]}
      </label>)}
      <p className="muted">保存后，下次歌单同步会排除此分 P 对应的演唱记录。</p>
      <div className="button-row">
        <button type="button" onClick={() => void save(true)}>{review.excluded ? '保存原因' : '从歌单排除'}</button>
        {review.excluded && <button type="button" onClick={() => void save(false)}>撤销排除</button>}
      </div>
    </fieldset>
    {error && <p className="notice error" role="alert">{error}</p>}
  </details>;
}
