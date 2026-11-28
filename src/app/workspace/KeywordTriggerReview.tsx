import { keywordTriggerLabel, type KeywordTrigger } from '../../core/admin/keywordTriggers';
import { formatSubtitleTime } from '../../core/admin/subtitles';

export function KeywordSubtitleText({ text, trigger }: { text: string; trigger?: KeywordTrigger }) {
  if (!trigger) return <>{text}</>;
  const terms = (trigger.forms.length ? trigger.forms : trigger.keywords).slice().sort((a, b) => b.length - a.length);
  const pattern = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  return <>{text.split(new RegExp(`(${pattern})`, 'iu')).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}

export function KeywordTriggerReview({ triggers, canSeek, onSeek }: {
  triggers: KeywordTrigger[]; canSeek: boolean; onSeek: (trigger: KeywordTrigger) => void;
}) {
  return <section className="keyword-triggers" aria-label="关键词触发原因">
    <h3>关键词触发原因</h3>
    {triggers.length === 0 && <p className="muted">缺少可定位的命中记录。</p>}
    {triggers.map(trigger => <div className="keyword-trigger" key={`${trigger.start}-${trigger.end}-${trigger.text}`}>
      <div className="keyword-trigger-heading"><strong>{keywordTriggerLabel(trigger)}</strong>
        <button type="button" disabled={!canSeek} onClick={() => onSeek(trigger)}>定位原片 {formatSubtitleTime(trigger.start).replace(',', '.')}</button></div>
      <p>「<KeywordSubtitleText text={trigger.text} trigger={trigger} />」</p>
      {trigger.reason && <p className="muted">{trigger.reason}</p>}
    </div>)}
  </section>;
}
