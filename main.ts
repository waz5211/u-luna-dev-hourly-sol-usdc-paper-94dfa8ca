// Hourly bars paper-trading bot: selective cross-sectional momentum with a
// volatility penalty, a market-regime gross-exposure dial, slow rebalancing
// inside a no-trade band, and a hard per-position stop. Long only, no leverage.
//
// Idea: buy-and-hold spreads capital evenly over every symbol from bar zero,
// including the ones sliding downhill. This bot instead concentrates on the
// few symbols whose recent hourly trend is strongest relative to their own
// noise, holds less overall when the whole board is falling, and trades
// rarely (fees plus pool impact punish churn at hourly cadence).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const FIRST_TRADE_BAR = 6; // hours of history before the first decision
const REBALANCE_EVERY = 4; // hours between portfolio re-decisions
const TOP_K = 4; // symbols held at most
const MAX_WEIGHT = 0.24; // per-symbol cap, just under the harness cap
const BAND = 0.04; // ignore weight drift smaller than this share of equity
const STOP_LOSS = 0.07; // exit a position down this far from its cost
const MAX_IMPACT_BPS = 60n; // shrink buys whose pool impact exceeds this
const SLIPPAGE_BPS = 250; // tolerance for the next open vs the latest close
const MIN_SCORE = 0.0015; // a symbol must clear this to be bought at all

// ---- history --------------------------------------------------------------
const closes = new Map<string, number[]>();
const lastBarT = new Map<string, number>();
let filledTrades = 0;
let lastRebalanceSeq = -REBALANCE_EVERY;

function recordBars(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    if ((lastBarT.get(bar.symbol) ?? -1) >= bar.t) continue;
    lastBarT.set(bar.symbol, bar.t);
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const price = Number(bar.c) / 10 ** meta.price_scale;
    if (!(price > 0)) continue;
    const series = closes.get(bar.symbol) ?? [];
    series.push(price);
    if (series.length > 96) series.shift();
    closes.set(bar.symbol, series);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades += 1;
  }
}

// ---- small numeric helpers --------------------------------------------------
function retOver(series: number[], hours: number): number | null {
  if (series.length <= hours) return null;
  const then = series[series.length - 1 - hours]!;
  return series[series.length - 1]! / then - 1;
}

function hourlyVol(series: number[], hours: number): number {
  const n = Math.min(hours, series.length - 1);
  if (n < 3) return 0.02;
  const rets: number[] = [];
  for (let i = series.length - n; i < series.length; i++) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function ema(series: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = series[0]!;
  for (let i = 1; i < series.length; i++) value += k * (series[i]! - value);
  return value;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Momentum score: blended trailing returns, scaled by the symbol's own
// hourly volatility so a calm grinder can outrank a wild spike, with a small
// bonus for trading above its short EMA and a penalty below it.
function scoreSymbol(series: number[]): number | null {
  const r6 = retOver(series, 6);
  if (r6 === null) return null;
  const r12 = retOver(series, 12) ?? r6;
  const r24 = retOver(series, 24) ?? r12;
  const blend = 0.45 * r6 + 0.35 * r12 + 0.2 * r24;
  const vol = hourlyVol(series, 24);
  const trendGap = series[series.length - 1]! / ema(series, 12) - 1;
  return blend / (1 + 14 * vol) + 0.35 * trendGap;
}

// Gross exposure from the board-wide trend: full size in a rising tape,
// scaled back when the median symbol is falling, mostly cash in a rout.
function targetGross(medianRet12: number): number {
  if (medianRet12 >= 0.01) return 0.96;
  if (medianRet12 >= -0.01) return 0.85;
  if (medianRet12 >= -0.04) return 0.6;
  return 0.35;
}

// ---- decision ---------------------------------------------------------------
function decide(state: BarsState, batch: Batch): OrderInput[] {
  recordBars(state, batch);
  if (state.warmingUp) return [];
  const seq = state.seq;
  const equity = Number(state.equity);
  if (!(equity > 0)) return [];

  const orders: OrderInput[] = [];
  const soldThisBar = new Set<string>();

  // Stop-loss pass runs every bar, outside the rebalance cadence.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n || pos.cost <= 0n) continue;
    const worth = state.value(symbol, pos.qty);
    if (Number(worth) < Number(pos.cost) * (1 - STOP_LOSS)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      soldThisBar.add(symbol);
    }
  }

  const due = seq >= FIRST_TRADE_BAR && seq - lastRebalanceSeq >= REBALANCE_EVERY;
  if (!due) return orders;
  lastRebalanceSeq = seq;

  // Score the board.
  const scored: { symbol: string; score: number; ret12: number }[] = [];
  for (const symbol of state.symbols.keys()) {
    const series = closes.get(symbol);
    if (!series) continue;
    const score = scoreSymbol(series);
    if (score === null) continue;
    scored.push({ symbol, score, ret12: retOver(series, 12) ?? retOver(series, 6) ?? 0 });
  }
  if (scored.length === 0) return orders;
  scored.sort((a, b) => b.score - a.score);

  const gross = targetGross(median(scored.map((s) => s.ret12)));
  const picks = scored.filter((s) => s.score > MIN_SCORE).slice(0, TOP_K);
  const pickGross = gross;

  // Target weights proportional to score, capped, renormalised to gross.
  const target = new Map<string, number>();
  if (picks.length > 0) {
    const totalScore = picks.reduce((a, p) => a + p.score, 0);
    let assigned = 0;
    for (const pick of picks) {
      const w = Math.min(MAX_WEIGHT, (pickGross * pick.score) / totalScore);
      target.set(pick.symbol, w);
      assigned += w;
    }
    // Hand leftover (from capping) to uncapped picks, strongest first.
    let leftover = pickGross - assigned;
    for (const pick of picks) {
      if (leftover <= 0.001) break;
      const room = MAX_WEIGHT - (target.get(pick.symbol) ?? 0);
      const add = Math.min(room, leftover);
      if (add > 0) {
        target.set(pick.symbol, (target.get(pick.symbol) ?? 0) + add);
        leftover -= add;
      }
    }
  }

  // Current weights.
  const current = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    if (pos.qty > 0n) current.set(symbol, Number(state.value(symbol, pos.qty)) / equity);
  }

  // The guardrail wants at least 8 trades; late in a short window, tighten
  // the band so the count is met by genuine rebalancing rather than churn.
  const band = seq > 44 && filledTrades < 8 ? BAND / 3 : BAND;

  // Sells first: exits and trims. (Proceeds cannot fund same-reply buys, so
  // buys below are sized against cash on hand only.)
  for (const [symbol, weight] of current) {
    if (soldThisBar.has(symbol)) continue;
    const want = target.get(symbol) ?? 0;
    const pos = state.positions.get(symbol)!;
    if (want <= 0) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      soldThisBar.add(symbol);
    } else if (weight - want > band) {
      const trimShare = (weight - want) / weight;
      const qty = (pos.qty * BigInt(Math.floor(trimShare * 10000))) / 10000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        soldThisBar.add(symbol);
      }
    }
  }

  // Buys: top up underweight picks with cash on hand, respecting the
  // harness weight cap and shrinking orders that would move a shallow pool.
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const pick of picks) {
    if (soldThisBar.has(pick.symbol)) continue;
    const want = target.get(pick.symbol) ?? 0;
    const have = current.get(pick.symbol) ?? 0;
    if (want - have <= band) continue;
    let notional = BigInt(Math.floor((want - have) * equity));
    const room = state.weightRoom(pick.symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    const impact = state.impactBps(pick.symbol, notional);
    if (impact !== null && impact > MAX_IMPACT_BPS && impact > 0n) {
      notional = (notional * MAX_IMPACT_BPS) / impact;
    }
    if (notional < minNotional || notional <= 0n) continue;
    orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= notional;
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
