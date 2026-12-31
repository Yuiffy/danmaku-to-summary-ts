'use client';
import { useState } from 'react';
import type { AIUsageReport, Receipt } from '../../services/admin/AIUsageReport';
import { useResource } from './client';
import styles from './AIUsage.module.css';

const names: Record<string, string> = {'astra-activity-boundaries-audio':'Astra 活动音频',
  'astra-publication-native':'Astra 发布前复核',
  'clip-recall':'切片召回',
  'clip-rank':'切片排序',
  'clip-boundary':'边界复核',
  'clip-repair':'切片修复',
  'clip-detail':'切片细化',
  'clip-coverage':'覆盖检查',
  'clip-source':'素材复核',
  'clip-actor':'人物复核',
  'clip-story':'剧情规划',
  'clip-effects':'视觉效果',
  'clip-quality':'质量检查',
  'clip-publication':'发布文案',
  'clip-precision':'精剪',
  'clip-analysis':'切片分析',
  'qq-chat':'QQ 对话',
  'qq-image':'QQ 生图',
  'live-qa':'直播问答',
  'admin-feedback':'管理反馈',
  'bili-comments':'B站评论',
  'service-text':'服务端文本',
  'activity-review':'活动复核',
  'comic-image':'漫画生图',
  'comic-text':'漫画脚本',
  'embeddings':'向量检索',
  'summary':'自动总结',
  'live-summary':'直播总结',
  'text':'文本生成',
  'replies':'回复',
  'clip-enhancement':'切片增强',
  'clip-selection':'切片选题',
  'clip-verification':'切片复核',
  'own-clips':'自播切片',
  'clips':'其他切片',
  'speaker-vision':'说话人识别',
  'connection-test':'接入验证'};
const label = (key: string) => names[key] || key;
const fmt = (n: number) => n.toLocaleString('zh-CN');
const dollars = (n: number) => '$' + n.toFixed(n < .01 ? 6 : 4);
const columns = ['流程','渠道','模型','请求','失败','回退','输入','缓存命中','输出','推理','已知 Token','用量缺失','官方估算 USD'];
const cells = (r: Receipt) => [label(r.flow), r.provider, r.model, r.calls, r.failed, r.fallback,
  r.input, r.cached, r.output, r.reasoning, r.tokens, r.missing, r.priced ? r.usd.toFixed(6) : '—'];
function download(rows: Receipt[], day: string) {
  const csv = [['日期', ...columns], ...rows.map(r => [day, ...cells(r)])]
    .map(row => row.map(x => String(x).replace(/^[-+=@]/, "'$&")).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
  link.download = 'AI用量-' + day + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
function sum(rows: Receipt[], field: 'tokens'|'input'|'output'|'usd'|'calls'|'failed'|'fallback'|'priced'|'missing') {
  return rows.reduce((n,r) => n + r[field], 0);
}

export function AIUsage() {
  const { data, loading, error, refresh } = useResource<AIUsageReport>('/ai-usage', 60000, true);
  const [date, setDate] = useState(''), [provider, setProvider] = useState(''), [flow, setFlow] = useState('');
  const [metric, setMetric] = useState<'tokens'|'usd'>('tokens');
  if (!data) return <div className="notice">{error || '正在读取 AI 用量…'} <button onClick={refresh}>刷新</button></div>;
  const day = data.dates.includes(date) ? date : data.dates[0];
  const pool = data.rows.filter(r => (!provider || r.provider === provider) && (!flow || r.flow === flow));
  const rows = pool.filter(r => r.day === day).sort((a,b) => b.usd - a.usd || b.tokens - a.tokens);
  const official = rows.filter(r => r.provider === data.officialName);
  const priced = sum(official,'priced');
  const trend = [...data.dates].reverse().map(d => {
    const group = pool.filter(r => r.day === d);
    return { d, value: sum(group,metric), known: metric === 'usd' ? sum(group,'priced') : sum(group,'calls') - sum(group,'missing') };
  });
  const max = Math.max(.000000001, ...trend.map(x => x.value));
  const channel = (id: string) => id === data.officialName ? 'OpenAI 官方' : id;
  return <section className={styles.root}>
    {error && <div className="notice error" role="alert">刷新失败，保留上次数据。{error}</div>}
    <div className={styles.tools}>
      <select aria-label="统计日期" value={day} onChange={e => setDate(e.target.value)}>
        {data.dates.map((d,i) => <option key={d} value={d}>{i===0?'今天 · ':i===1?'昨天 · ':''}{d}</option>)}
      </select>
      <select aria-label="渠道" value={provider} onChange={e => setProvider(e.target.value)}>
        <option value="">全部渠道</option>
        {Array.from(new Set(data.rows.map(r=>r.provider))).map(p=><option key={p} value={p}>{channel(p)}</option>)}
      </select>
      <select aria-label="流程" value={flow} onChange={e => setFlow(e.target.value)}>
        <option value="">全部流程</option>
        {Array.from(new Set(data.rows.map(r=>r.flow))).map(f=><option key={f} value={f}>{label(f)}</option>)}
      </select>
      <button onClick={refresh} disabled={loading}>刷新</button>
      <button className="primary" disabled={!rows.length} onClick={()=>download(rows,day)}>导出 CSV</button>
    </div>
    <div className={styles.stats}>
      <article>官方预估费用<strong>{priced ? dollars(sum(official,'usd')) : '—'}</strong>
        <small>{priced} 次已估价 · {sum(official,'calls')-priced} 次未估价</small></article>
      <article>官方已知 Token<strong>{fmt(sum(official,'tokens'))}</strong><small>{fmt(sum(official,'calls'))} 次官方请求</small></article>
      <article>已知 Token 合计<strong>{fmt(sum(rows,'tokens'))}</strong><small>输入 {fmt(sum(rows,'input'))} · 输出 {fmt(sum(rows,'output'))}</small></article>
      <article>请求次数<strong>{fmt(sum(rows,'calls'))}</strong><small>失败 {sum(rows,'failed')} · 回退 {sum(rows,'fallback')} · 用量缺失 {sum(rows,'missing')}</small></article>
    </div>
    <article className={styles.chart}>
      <div className={styles.heading}><h2>近 30 天</h2><div>{(['tokens','usd'] as const).map(k=>
        <button key={k} className={metric===k?'primary':''} aria-pressed={metric===k} onClick={()=>setMetric(k)}>{k==='tokens'?'Token':'官方费用'}</button>)}</div></div>
      <div className={styles.bars}>{trend.map(({d,value,known},i) => {
        const title = d+' · '+(!known?'暂无数据':metric==='tokens'?fmt(value)+' Token':dollars(value));
        return <button key={d} title={title} aria-label={title} aria-pressed={d===day} onClick={()=>setDate(d)}>
          <span style={{height: Math.max(2,value/max*98)}} /><small>{i%5===0||i===29?d.slice(5).replace('-','/'):''}</small>
        </button>;
      })}</div>
    </article>
    <div className={styles.heading}><h2>流程与模型</h2><small>北京时间 · 每分钟刷新 · {data.generated}</small></div>
    <div className={styles.detail}>{!rows.length ? <p>当天暂无符合筛选条件的记录</p> :
      <table><thead><tr>{columns.map(c=><th key={c}>{c}</th>)}</tr></thead>
        <tbody>{rows.map(r=><tr key={[r.flow,r.model,r.provider].join(':')}>{cells(r).map((x,i)=>
          <td key={i} title={i===1?r.provider:undefined}>{i===1?channel(r.provider):typeof x==='number'?fmt(x):x}</td>)}</tr>)}</tbody></table>}
    </div>
    <footer>按实际请求渠道统计，回退会增加一次请求。缓存命中和推理为明细，不重复累加。未返回用量的请求不计入已知合计。
      官方费用按 {data.basis} 估算，不含未定价的图片等请求。缺少缓存明细时按未命中计算。
      {data.malformed>0 && <b> 已跳过 {data.malformed} 条无效记录。</b>}
      <a target="_blank" rel="noreferrer" href="https://platform.openai.com/usage">核对官方用量 ↗</a>
      <a target="_blank" rel="noreferrer" href="https://platform.openai.com/settings/organization/billing/overview">查看余额 ↗</a>
    </footer>
  </section>;
}
