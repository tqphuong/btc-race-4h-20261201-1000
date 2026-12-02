// BTC scalp race bot — "Donchian core + adaptive momentum churn"
//
// Idea (built from the kit's dev window, no copied strategy):
//   * CORE: a slow breakout rider. When the close makes a new 60-bar high,
//     buy $500 of cbBTC and ride it with a 100 bps trailing stop (peak close
//     minus 100 bps). The dev window trends up ~2.9% over 24h, so the core
//     harvests the trend legs; the wide stop keeps it in through noise.
//   * CHURN: a fast momentum flipper that trades $100 units on top of (or
//     instead of) the core, so the bot keeps making its 20+ trades per
//     240-bar window even in flat stretches. It buys $100 when the 5-minute
//     return exceeds an adaptive threshold and sells that unit back when the
//     5-minute return turns equally negative. The threshold adapts to recent
//     volatility: clamp(0.65 * stdev of 5-min returns over 60 bars, 4, 11) bps.
//     A second $100 unit is added only on a strong move (5-min return at least
//     8 bps above the threshold); the churn sells all its units back together
//     when the 5-minute return turns equally negative.
//   * Only one position ever (long only, one symbol). All decisions are pure
//     functions of the bars seen; no clock, no randomness, no environment.
//
// v2 parameters (from local backtests on the dev window):
//   DONCHIAN_N=60, CORE_SIZE=$500, TRAIL_BPS=100,
//   MOM_K=5, VOL_MULT=0.65, THR_LO=4, THR_HI=11, CHURN_UNIT=$100,
//   SECOND_UNIT_EXTRA_BPS=8, MAX_SLIPPAGE=200bps.
// v2 change: the churn may hold a SECOND $100 unit when the 5-minute return
// is strong (r5 >= thr + 8 bps). v1 held at most one unit and its quietest
// 240-bar stretch made only 21 trades — one bad bar from missing the
// guardrail. v2's worst stretch makes 23 trades for less dev PnL.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const DONCHIAN_N = 60;
const TRAIL_BPS = 100;
const MOM_K = 5;
const VOL_WINDOW = 60;
const VOL_MULT = 0.65;
const THR_LO_BPS = 4;
const THR_HI_BPS = 11;
const SECOND_UNIT_EXTRA_BPS = 8;
const MAX_SLIPPAGE_BPS = 200;

let quoteUnit = 1_000_000n; // 10^quote_scale, set from hello
let minNotional = 100_000_000n; // set from hello.fees

const closes: number[] = [];
const highs: number[] = [];
const ret5: number[] = []; // 5-minute returns in bps, one per bar

let coreHolding = false;
let peakPx = 0;
let churnQty = 0n; // qty (base units) bought by churn buys and still held
let orderNo = 0;

function priceOf(state: BarsState): number {
  const sym = state.symbols.get(SYMBOL);
  const bar = state.latest.get(SYMBOL);
  if (sym === undefined || bar === undefined) return NaN;
  return Number(BigInt(bar.c)) / 10 ** sym.price_scale;
}

function highOf(state: BarsState): number {
  const sym = state.symbols.get(SYMBOL);
  const bar = state.latest.get(SYMBOL);
  if (sym === undefined || bar === undefined) return NaN;
  return Number(BigInt(bar.h)) / 10 ** sym.price_scale;
}

/** Adaptive momentum threshold in bps from the last VOL_WINDOW 5-min returns. */
function thresholdBps(): number {
  const n = ret5.length;
  if (n < VOL_WINDOW) return THR_HI_BPS;
  const seg = ret5.slice(n - VOL_WINDOW);
  let mean = 0;
  for (const r of seg) mean += r;
  mean /= seg.length;
  let variance = 0;
  for (const r of seg) variance += (r - mean) * (r - mean);
  const sd = Math.sqrt(variance / seg.length);
  const thr = VOL_MULT * sd;
  if (thr < THR_LO_BPS) return THR_LO_BPS;
  if (thr > THR_HI_BPS) return THR_HI_BPS;
  return thr;
}

function donchianHigh(): number | null {
  const n = highs.length;
  if (n <= DONCHIAN_N) return null;
  let m = -Infinity;
  for (let i = n - DONCHIAN_N - 1; i < n - 1; i++) {
    // highs of the previous DONCHIAN_N bars, excluding the current bar's high
    if (highs[i]! > m) m = highs[i]!;
  }
  return m;
}

function buyOrder(notional: bigint, tag: string): OrderInput {
  orderNo += 1;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${tag}${orderNo}` };
}

function sellOrder(qty: bigint, tag: string): OrderInput {
  orderNo += 1;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${tag}${orderNo}` };
}

await runBars({
  onHello(state) {
    quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state, batch) {
    // Fold fills first: they tell us which of our tagged orders actually filled.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      const qty = BigInt(fill.qty);
      if (fill.client_id.startsWith('cb')) {
        coreHolding = true;
        peakPx = priceOf(state);
      } else if (fill.client_id.startsWith('hb')) {
        churnQty += qty;
      } else if (fill.client_id.startsWith('hs')) {
        churnQty -= qty;
        if (churnQty < 0n) churnQty = 0n;
      } else if (fill.client_id.startsWith('fl')) {
        coreHolding = false;
        churnQty = 0n;
      }
    }

    if (state.warmingUp) return [];

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = priceOf(state);
    const high = highOf(state);
    if (!Number.isFinite(close) || !Number.isFinite(high)) return [];

    closes.push(close);
    highs.push(high);
    const i = closes.length - 1;
    if (i >= MOM_K) ret5.push(((closes[i]! / closes[i - MOM_K]!) - 1) * 10_000);
    else ret5.push(0);

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const thr = thresholdBps();
    const r5 = ret5.length > 0 ? ret5[ret5.length - 1]! : 0;

    // --- core trailing stop: sell everything ---
    if (coreHolding && heldQty > 0n) {
      if (close > peakPx) peakPx = close;
      if (close <= peakPx * (1 - TRAIL_BPS / 10_000)) {
        return [sellOrder(heldQty, 'fl')];
      }
    }

    const coreSize = 500n * quoteUnit;
    const churnUnit = 100n * quoteUnit;

    if (heldQty === 0n) {
      // --- flat: core breakout entry has priority ---
      const dh = donchianHigh();
      if (dh !== null && close >= dh && state.cash >= coreSize) {
        return [buyOrder(coreSize, 'cb')];
      }
      // --- else churn entry ---
      if (i >= MOM_K && r5 >= thr && state.cash >= churnUnit) {
        return [buyOrder(churnUnit, 'hb')];
      }
      return [];
    }

    // --- holding: churn buy (one $100 unit, a second on a strong move) or churn sell ---
    const churnValue = state.value(SYMBOL, churnQty);
    if (i >= MOM_K && r5 >= thr && churnValue < churnUnit && state.cash >= churnUnit) {
      return [buyOrder(churnUnit, 'hb')];
    }
    if (i >= MOM_K && r5 >= thr + SECOND_UNIT_EXTRA_BPS && churnValue < churnUnit * 2n && state.cash >= churnUnit) {
      return [buyOrder(churnUnit, 'hb')];
    }
    if (i >= MOM_K && r5 <= -thr && churnQty > 0n) {
      const qsell = churnQty <= heldQty ? churnQty : heldQty;
      const sellValue = state.value(SYMBOL, qsell);
      if (sellValue >= minNotional || qsell === heldQty) {
        return [sellOrder(qsell, 'hs')];
      }
    }
    return [];
  },
});
