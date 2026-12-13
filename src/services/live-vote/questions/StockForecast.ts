import type { StockQuote } from './StockSearch';

export interface IntradayBar {
  at: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

export interface StockForecast {
  symbol: string;
  market: StockQuote['market'];
  target: 'intraday-high' | 'close';
  asOf: string;
  baselinePrice: number;
  baselineBar: string | null;
  sampleDays: number;
  quantiles: { p10: number; p50: number; p90: number } | null;
  currentDayHigh: number | null;
  currentDayHighChangePercent: number | null;
  notice: string;
}

function percentile(values: number[], probability: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position), upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function shanghaiDate(value: string): string { return value.slice(0, 10); }
function shanghaiMinute(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/u.exec(value);
  return match ? Number(match[2]) * 60 + Number(match[3]) : -1;
}

/** One sample per historical trading day, using only bars visible at the forecast time. */
export function forecastStock(quote: StockQuote, bars: readonly IntradayBar[], target: StockForecast['target']): StockForecast {
  const source = quote.sourceTime.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/u, '$1-$2-$3 $4:$5:$6').replaceAll('/', '-');
  const sourceDate = shanghaiDate(source), sourceMinute = shanghaiMinute(source);
  const usable = bars.filter(bar => Number.isFinite(bar.close) && bar.close > 0 && shanghaiMinute(bar.at) >= 0);
  const current = usable.filter(bar => shanghaiDate(bar.at) === sourceDate && shanghaiMinute(bar.at) < sourceMinute).sort((a, b) => a.at.localeCompare(b.at));
  const baselineBar = current.at(-1), baselinePrice = quote.price > 0 ? quote.price : baselineBar?.close || 0;
  const currentDayHigh = current.length ? Math.max(...current.map(bar => bar.high)) : null;
  const days = new Map<string, IntradayBar[]>();
  for (const bar of usable) {
    const date = shanghaiDate(bar.at);
    if (date >= sourceDate) continue;
    const list = days.get(date) || [];
    list.push(bar); days.set(date, list);
  }
  const samples: number[] = [];
  for (const day of days.values()) {
    const prior = day.filter(bar => shanghaiMinute(bar.at) <= (baselineBar ? shanghaiMinute(baselineBar.at) : sourceMinute)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    if (!prior || prior.close <= 0) continue;
    const future = day.filter(bar => shanghaiMinute(bar.at) > shanghaiMinute(prior.at));
    if (!future.length) continue;
    const value = target === 'intraday-high' ? Math.max(prior.close, ...future.map(bar => bar.high)) / prior.close - 1 : future.at(-1)!.close / prior.close - 1;
    if (Number.isFinite(value)) samples.push(value);
  }
  const enough = samples.length >= 5 && baselinePrice > 0;
  return {
    symbol: quote.symbol, market: quote.market, target, asOf: source, baselinePrice, baselineBar: baselineBar?.at || null,
    sampleDays: samples.length, quantiles: enough ? { p10: percentile(samples, 0.1), p50: percentile(samples, 0.5), p90: percentile(samples, 0.9) } : null,
    currentDayHigh, currentDayHighChangePercent: currentDayHigh && baselinePrice > 0 ? currentDayHigh / baselinePrice - 1 : null,
    notice: enough ? '这是按历史交易日同一盘中时点计算的经验区间，不是收益保证；样本按交易日计数。' : '历史完整交易日样本不足，暂不显示预测区间；仅保留已取得的行情观察。'
  };
}

export function parseEastmoneyKlines(input: unknown): IntradayBar[] {
  if (!input || typeof input !== 'object' || !Array.isArray((input as any).data?.klines)) return [];
  return (input as any).data.klines.flatMap((row: unknown) => {
    if (typeof row !== 'string') return [];
    const [at, open, close, high, low, volume] = row.split(','), values = [open, close, high, low, volume].map(Number);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(at) || values.some(value => !Number.isFinite(value)) || values.slice(0, 4).some(value => value <= 0)) return [];
    return [{ at, open: values[0], close: values[1], high: values[2], low: values[3], volume: values[4] }];
  });
}

export function eastmoneySecurityId(symbol: string): string | undefined {
  const match = /^(hk\d{5}|sh\d{6}|sz\d{6}|bj\d{6})$/u.exec(symbol);
  if (!match) return undefined;
  const exchange = match[1].slice(0, 2), code = match[1].slice(2);
  return `${exchange === 'hk' ? '116' : exchange === 'sh' ? '1' : '0'}.${code}`;
}
