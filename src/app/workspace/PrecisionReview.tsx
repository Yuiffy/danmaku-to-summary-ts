'use client';
import Image from 'next/image';
import { useRef, useState } from 'react';
import type { AdminJob, ClipDetail } from '../../core/admin/contracts';
import { subtitleRows } from '../../core/admin/subtitles';
import { reviewablePeerIds } from '../../core/admin/peerSupportSummary';
import { api, statusText } from './client';
import { SourcePlayer } from './SourcePlayer';
import { PrecisionPanel, usePrecisionMark } from './PrecisionMarks';
import { precisionResult } from './precisionResults';
import { CancelUpload } from './CancelUpload';
import styles from './PrecisionReview.module.css';

export function PrecisionReview({ detail, refresh, refreshList, onJobs, error, processing, edit }: {
  detail: ClipDetail; refresh: () => void; refreshList: () => void; onJobs: () => void;
  error: string; processing: boolean; edit: ReturnType<typeof usePrecisionMark>;
}) {
  const { clip, precision } = detail, id = clip.id;
  const result = precisionResult(clip, precision), preview = precision?.preview, delivery = precision?.delivery;
  const [view, setView] = useState<'edit' | 'original' | 'source'>(() =>
    preview?.available && !preview.stale ? 'edit' : detail.media ? 'original' : 'source');
  const [sourceOrigin, setOrigin] = useState<number>(), [sourceKind, setSourceKind] = useState('live_speech');
  const [failure, setFailure] = useState(''), [pending, setPending] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false), [coverFailed, setCoverFailed] = useState(false);
  const [override, setOverride] = useState(''), [lastJob, setLastJob] = useState<AdminJob>();
  const [tab, setTab] = useState('copy');
  const edited = useRef<HTMLVideoElement>(null), original = useRef<HTMLVideoElement>(null), posting = useRef(false);
  const reviewing = view === 'edit', source = view === 'source';
  const job = !lastJob || precision?.publicationJob && precision.publicationJob.updatedAt >= lastJob.updatedAt
    ? precision?.publicationJob : lastJob;
  const active = job && ['queued', 'running'].includes(job.status);
  const receipt = result?.versions.find(v => v.submission)?.submission;
  const inQueue = delivery?.status && ['queued', 'uploading', 'upload_queued', 'cancelling'].includes(delivery.status);
  const busy = !!(processing || active || pending || inQueue);
  const peer = delivery?.peerCoverage;
  const peers = reviewablePeerIds(peer?.decision);
  const peerReview = peers.length && ['covered', 'needs_review'].includes(peer?.status)
    && peer?.decision?.failureKind !== 'platform_unavailable' ? JSON.stringify([peer.evidenceSha256, peers]) : '';
  const blocked = busy || !reviewing || !result?.preview?.href || !delivery || !!delivery.blocked || !!receipt
    || !!error || coverFailed || videoFailed || !!peerReview && peerReview !== override;
  const rows = subtitleRows(reviewing ? delivery?.subtitles || '' : source ? detail.source.subtitles : detail.subtitles);
  const select = (next: typeof view) => {
    edited.current?.pause();
    original.current?.pause();
    if (next === 'source' && !source) setOrigin(undefined);
    setView(next);
  };
  const submit = async () => {
    if (posting.current || blocked || !delivery || !preview) return;
    if (!window.confirm('确认已审核 #' + id + ' 的高清精切、字幕、封面和投稿文案，并授权入队投稿到 B 站？\n\n' + delivery.title)) return;
    posting.current = true; setPending(true); setFailure('');
    try {
      const started = await api<AdminJob>('/clips/' + id + '/actions', {
        action: 'precision-publish', key: preview.key, revision: detail.revision, stamp: delivery.stamp,
        reviewed: true, publishApproved: true, sourceKind, peerCoverageOverride: !!peerReview && override === peerReview
      });
      setLastJob(started); setOverride('');
    } catch (e) { setFailure((e as Error).message); }
    finally { posting.current = false; setPending(false); refresh(); refreshList(); }
  };
  const url = '/api/admin/clips/' + id + '/assets/';
  return <>
    <div className="inspector-heading"><span className="mono">#{id} · {result?.label}</span>
      <button onClick={refresh}>刷新审核内容</button></div>
    <h2 className="clip-title">{delivery?.title || clip.reviewTitle || clip.title}</h2>
    <div className={styles.meta}>{clip.streamerName || clip.roomId}
      {delivery && <strong>精切 {Math.round(delivery.duration)} 秒</strong>}
      <span>原片 {clip.duration || '时长待确认'}</span>{clip.start && <span>源起点 {clip.start}</span>}</div>
    {(error || failure) && <div className="notice error" role="alert">{failure || error}</div>}
    {preview?.stale && <div className="notice" role="status">精切对应旧版原片，仅供对照。</div>}
    {!preview?.available && <div className="notice error" role="alert">精切文件已变更或不可用，投稿已暂停。</div>}
    <div className={styles.switcher}>
      <div className="segmented" role="group" aria-label="预览版本">
        <button className={reviewing ? 'selected' : ''} aria-pressed={reviewing} disabled={!result?.preview?.href}
          onClick={() => select('edit')}>精切</button>
        <button className={!reviewing && (!source || !detail.media) ? 'selected' : ''} disabled={!detail.media && !detail.source.available}
          aria-pressed={!reviewing && (!source || !detail.media)} onClick={() => select(detail.media ? 'original' : 'source')}>原片对照</button>
        {detail.media && detail.source.available && <button className={source ? 'selected' : ''} aria-pressed={source}
          onClick={() => select('source')}>原录播</button>}
      </div>
      {result?.preview?.href && <a href={result.preview.href} onClick={() => { edited.current?.pause(); original.current?.pause(); }}
        target="_blank" rel="noreferrer">单独打开精切 ↗</a>}
    </div>
    {result?.preview?.href && <div hidden={!reviewing}>
      <video className="review-video" ref={edited} controls playsInline preload="metadata" aria-label="精切成片"
        src={result.preview.href} onError={() => setVideoFailed(true)} onLoadedMetadata={() => setVideoFailed(false)} />
    </div>}
    {view === 'original' && <video className="review-video" aria-label="原普通版" controls playsInline ref={original}
      src={url + 'media?v=' + detail.mediaRevision} preload="metadata" />}
    {source && detail.source.available && <SourcePlayer id={id} revision={detail.sourceRevision || detail.revision}
      subtitles={detail.source.subtitles} video={original} onOrigin={setOrigin} />}
    {!reviewing && <div className={styles.comparison}>原片仅供对照，投稿版本仍为精切。原片状态 · {statusText(clip.status)}</div>}
    {(coverFailed || videoFailed) && <div className="notice error" role="alert">精切视频或封面加载失败，请刷新后重新核对。</div>}
    {reviewing && delivery && <div className="tabs">{[['copy','封面与文案'],['subtitles','精切字幕 · ' + rows.length]].map(([key, label]) =>
      <button key={key} className={tab === key ? 'selected' : ''} onClick={() => setTab(key)}>{label}</button>)}</div>}
    {reviewing && delivery && <section hidden={tab !== 'copy'} aria-label="精切投稿资料">
      <div className={styles.copy}>
        <Image src={url + 'precision-cover?v=' + delivery.stamp} width={480} height={270} unoptimized alt="精切投稿封面"
          onError={() => setCoverFailed(true)} onLoad={() => setCoverFailed(false)} />
        <div><p>{delivery.description}</p><p className="muted">{delivery.tags.join(' · ')}</p></div>
      </div>
    </section>}
    {(!reviewing || tab === 'subtitles') && <div className="subtitle-list">{rows.map(row =>
      <button key={row.id} disabled={source && sourceOrigin === undefined} onClick={() => {
        const player = reviewing ? edited.current : original.current;
        if (player) player.currentTime = Math.max(0, row.at - (source ? sourceOrigin || 0 : 0));
      }}><span className="mono">{row.id} · {row.time}</span><span>{row.text}</span></button>)}</div>}
    {receipt && <p className={styles.result}>精切已投稿 <a href={receipt.href} target="_blank" rel="noreferrer">{receipt.bvid} ↗</a></p>}
    {result?.versions.map(v => <p className={styles.result} key={v.id}><a href={v.href} target="_blank" rel="noreferrer">
      精切登记 #{v.id} · {v.title} ↗</a>{v.submission && v.submission !== receipt
      && <a href={v.submission.href} target="_blank" rel="noreferrer">{v.submission.bvid} ↗</a>}</p>)}
    {job && !receipt && <div role="status" className={'notice' + (job.status === 'failed' ? ' error' : '')}>
      {active ? job.phase || '精切投稿正在排队' : inQueue ? '精切已加入投稿队列' : 'failure' in job && job.failure || statusText(job.status)}
      <button onClick={onJobs}>查看任务 ↗</button></div>}
    {inQueue && delivery?.registeredId && <CancelUpload clipId={delivery.registeredId} onCancelled={refresh} />}
    {reviewing && !receipt && !inQueue && !active && (precision?.deliveryIssue || delivery?.blocked) &&
      <div className="notice" role="status">{precision?.deliveryIssue || delivery?.blocked}</div>}
    {reviewing && !receipt && delivery && !delivery.blocked && !inQueue && !active && <footer className={styles.action}>
      {peerReview && <div className="notice">{peer.reason}
        <p>{peers.map(bvid => <a key={bvid} href={'https://www.bilibili.com/video/' + bvid + '/'} target="_blank" rel="noreferrer">{bvid} ↗ </a>)}</p>
        <label><input type="checkbox" checked={override === peerReview}
          onChange={e => setOverride(e.target.checked ? peerReview : '')} />已核对同题稿，仍要投稿精切</label></div>}
      <div className={styles.submit}>
        <label>内容归属<select value={sourceKind} disabled={busy} onChange={e => setSourceKind(e.target.value)}>
          <option value="live_speech">主播本人发言</option><option value="recount">转述</option>
          <option value="playback">播放内容</option><option value="audience">观众发言</option></select></label>
        <button className="primary" disabled={blocked} onClick={() => void submit()}>{pending ? '正在提交…' : '审核通过，投稿精切'}</button>
      </div>
    </footer>}
    <PrecisionPanel key={edit.mark?.key || 'unmarked'} edit={edit} disabled={busy} />
  </>;
}
