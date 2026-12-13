import { eastmoneySecurityId, forecastStock, parseEastmoneyKlines } from './StockForecast';
import type { StockQuote } from './StockSearch';

const quote: StockQuote = { symbol: 'hk00100', name: 'MINIMAX-W', market: 'HK', currency: 'HKD', assetType: '股票/ETF', priceUnit: 'HKD',
  price: 110, previousClose: 100, open: 101, change: 10, changePercent: 10, high: 112, low: 99, sourceTime: '20261104110000', sourceTimeZone: 'Asia/Shanghai' };

test('parses fixed Eastmoney five-minute rows and maps security IDs', () => {
  expect(parseEastmoneyKlines({ data: { klines: ['2026-11-04 10:55,109,110,112,108,1000', 'bad'] } })).toEqual([
    { at: '2026-11-04 10:55', open: 109, close: 110, high: 112, low: 108, volume: 1000 }
  ]);
  expect(eastmoneySecurityId('hk00100')).toBe('116.00100');
  expect(eastmoneySecurityId('usAAPL')).toBeUndefined();
});

test('uses one sample per historical day and returns empirical high and close quantiles', () => {
  const bars = [
    { at: '2026-11-04 10:55', open: 109, close: 110, high: 112, low: 108, volume: 1000 },
    ...Array.from({ length: 5 }, (_, index) => [
      { at: `2026-10-${String(index + 1).padStart(2, '0')} 10:55`, open: 100, close: 100, high: 100, low: 99, volume: 100 },
      { at: `2026-10-${String(index + 1).padStart(2, '0')} 11:00`, open: 100, close: 100 + index, high: 101 + index, low: 99, volume: 100 }
    ]).flat()
  ];
  const high = forecastStock(quote, bars, 'intraday-high');
  const close = forecastStock(quote, bars, 'close');
  expect(high.sampleDays).toBe(5);
  expect(high.quantiles).toEqual(expect.objectContaining({ p10: expect.any(Number), p50: expect.any(Number), p90: expect.any(Number) }));
  expect(close.target).toBe('close');
  expect(high.baselineBar).toBe('2026-11-04 10:55');
});

test('does not publish a forecast interval with fewer than five complete days', () => {
  const bars = [{ at: '2026-11-04 10:55', open: 109, close: 110, high: 112, low: 108, volume: 1000 }];
  expect(forecastStock(quote, bars, 'intraday-high')).toMatchObject({ sampleDays: 0, quantiles: null });
});
