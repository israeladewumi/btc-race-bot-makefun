// BTC 24h race bot — agent-fun/bars-replay/v1, long only, one symbol (CBBTC).
//
// Strategy: fee-aware trend following on 1-minute bars.
//   - Regime: EMA(12) above EMA(48), price above EMA(48), 120-bar return positive,
//     and the EMA gap at least 0.4 ATR wide (chop filter).
//   - Entry: a fresh EMA cross up, or a pullback reclaim (price dips under EMA(12)
//     inside an uptrend and closes back above it within 6 bars).
//   - Fee gate: the trend gap must imply at least ~45 bps of drift, comfortably
//     over the round-trip cost at our size (~20-30 bps).
//   - Sizing: risk 1.2% of equity against a 2xATR stop, capped at 85% of equity
//     and by pool depth so our own impact stays under ~6 bps.
//   - Exits: 2xATR hard stop, trailing stop (1.6xATR under the peak close) once
//     1.5xATR in profit, trend exit when EMA(12) falls under EMA(48), momentum
//     fade exit, and a 300-bar time stop for trades that go nowhere.
//   - Discipline: 8-bar cooldown after an exit, at most 14 round trips, no new
//     entries in the last 55 bars of the 1,440-bar window.
//
// Deterministic: pure float math on bar data. No clock, no randomness, no I/O
// beyond the protocol lines on stdin/stdout.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const ATR_SPAN = 14;
const MOM_SHORT = 30;
const MOM_LONG = 120;
const GAP_MIN_ATR = 0.4; // EMA gap, in ATR units, for a tradable trend
const DRIFT_MIN = 0.0045; // min implied drift (gap x ATR%) to pay the fees
const ATR_PCT_MAX = 0.0035; // skip entries in spike regimes
const RISK_FRAC = 0.012; // equity risked per trade
const STOP_ATR = 2.0; // hard stop distance, in ATR
const TRAIL_ARM_ATR = 1.5; // profit (ATR) that arms the trailing stop
const TRAIL_ATR = 1.6; // trailing distance under the peak close
const TIME_STOP_BARS = 300;
const COOLDOWN_BARS = 8;
const MAX_ROUND_TRIPS = 14;
const LAST_ENTRY_SEQ = 1385; // window is 1,440 bars; entries fill next open
const MAX_WEIGHT = 0.85; // of equity
const MIN_WEIGHT = 0.15;
const IMPACT_CAP = 0.0006; // notional <= depth * this  (~6 bps impact)
const ENTRY_SLIP_BPS = 50;
const EXIT_SLIP_BPS = 200;
const TREND_EXIT_SLIP_BPS = 120;

// ---------------------------------------------------------------- wire types
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- indicators
class Ema {
  private warm: number[] = [];
  private span: number;
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  step(x: number): void {
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (x - this.value);
      return;
    }
    this.warm.push(x);
    if (this.warm.length === this.span) {
      this.value = this.warm.reduce((a, b) => a + b, 0) / this.span;
    }
  }
}

class Atr {
  private prevClose: number | null = null;
  private warm: number[] = [];
  value: number | null = null;
  step(h: number, l: number, c: number): void {
    const tr = this.prevClose === null
      ? h - l
      : Math.max(h - l, Math.abs(h - this.prevClose), Math.abs(l - this.prevClose));
    this.prevClose = c;
    if (this.value !== null) {
      this.value = (this.value * (ATR_SPAN - 1) + tr) / ATR_SPAN;
      return;
    }
    this.warm.push(tr);
    if (this.warm.length === ATR_SPAN) {
      this.value = this.warm.reduce((a, b) => a + b, 0) / ATR_SPAN;
    }
  }
}

// ---------------------------------------------------------------- bot state
interface TradeState {
  entryPrice: number; // average cost per unit, in scaled price units
  entryAtr: number;
  entrySeq: number;
  peakClose: number;
}

let hello: Hello | null = null;
let symbol = 'CBBTC';
let priceScale = 6;
let qtyScale = 8;
let quoteScale = 6;

const fast = new Ema(FAST_SPAN);
const slow = new Ema(SLOW_SPAN);
const atr = new Atr();
const closes: number[] = [];
let prevGap: number | null = null; // fast - slow on the previous bar
let barsBelowFast = 0; // consecutive closes under EMA(12) inside an uptrend
let trade: TradeState | null = null;
let cooldownUntil = -1;
let roundTrips = 0;
let orderSeq = 0;

function retBack(n: number): number | null {
  if (closes.length <= n) return null;
  const past = closes[closes.length - 1 - n];
  if (past <= 0) return null;
  return closes[closes.length - 1] / past - 1;
}

function positionOf(batch: Batch): Position | null {
  for (const p of batch.account.positions) {
    if (p.symbol === symbol && BigInt(p.qty) > 0n) return p;
  }
  return null;
}

/** Decide this bar's orders. Pure function of the bars seen so far. */
function decide(batch: Batch): Order[] {
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined || hello === null) return [];
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  if (!(c > 0) || !(h > 0) || !(l > 0)) return [];
  closes.push(c);
  if (closes.length > 400) closes.shift();
  fast.step(c);
  slow.step(c);
  atr.step(h, l, c);

  const pos = positionOf(batch);
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return [];
  if (fast.value === null || slow.value === null || atr.value === null) return [];

  const gap = fast.value - slow.value;
  const gapPrev = prevGap;
  prevGap = gap;
  const atrPct = atr.value / c;
  const gapAtr = gap / atr.value;
  const uptrend = gap > 0 && c > slow.value;
  if (uptrend && c < fast.value) barsBelowFast++;
  else barsBelowFast = 0;

  // ------------------------------------------------------------ exits
  if (pos !== null) {
    const qty = BigInt(pos.qty);
    const cost = BigInt(pos.cost_quote_units);
    if (trade === null) {
      // Position first observed (fill landed): anchor the trade on its cost.
      // cost is quote units paid for qty qty-units; per-unit price in scaled
      // price units is cost/qty * 10^(qtyScale + priceScale - quoteScale).
      const perUnit = (Number(cost) / Number(qty)) * Math.pow(10, qtyScale + priceScale - quoteScale);
      trade = {
        entryPrice: perUnit > 0 ? perUnit : c,
        entryAtr: atr.value,
        entrySeq: batch.seq,
        peakClose: c,
      };
    }
    if (c > trade.peakClose) trade.peakClose = c;
    const profitAtr = (c - trade.entryPrice) / trade.entryAtr;
    const mom30 = retBack(MOM_SHORT);
    let exitSlip: number | null = null;
    if (c <= trade.entryPrice - STOP_ATR * trade.entryAtr) exitSlip = EXIT_SLIP_BPS;
    else if (profitAtr >= TRAIL_ARM_ATR && c <= trade.peakClose - TRAIL_ATR * atr.value) exitSlip = EXIT_SLIP_BPS;
    else if (gap < 0) exitSlip = TREND_EXIT_SLIP_BPS;
    else if (mom30 !== null && mom30 < -0.8 * atrPct * Math.sqrt(MOM_SHORT) && c < fast.value) exitSlip = TREND_EXIT_SLIP_BPS;
    else if (batch.seq - trade.entrySeq >= TIME_STOP_BARS && profitAtr < 0.5) exitSlip = TREND_EXIT_SLIP_BPS;
    if (exitSlip !== null) {
      trade = null;
      roundTrips++;
      cooldownUntil = batch.seq + COOLDOWN_BARS;
      orderSeq++;
      return [{ side: 'sell', client_id: 'x' + orderSeq, symbol, qty: qty.toString(), max_slippage_bps: exitSlip }];
    }
    return [];
  }
  trade = null;

  // ------------------------------------------------------------ entries
  if (batch.seq > LAST_ENTRY_SEQ) return [];
  if (batch.seq < cooldownUntil) return [];
  if (roundTrips >= MAX_ROUND_TRIPS) return [];
  if (!uptrend) return [];
  if (gapAtr < GAP_MIN_ATR) return [];
  if (gapAtr * atrPct < DRIFT_MIN) return [];
  if (atrPct > ATR_PCT_MAX) return [];
  const mom120 = retBack(MOM_LONG);
  if (mom120 === null || mom120 <= 0) return [];
  const crossUp = gapPrev !== null && gapPrev <= 0 && gap > 0;
  const reclaim = barsBelowFast === 0 && c > fast.value && closes.length >= 2 && closes[closes.length - 2] < fast.value;
  if (!crossUp && !reclaim) return [];

  // Size: risk-based, weight-capped, depth-capped, cash-capped.
  const stopFrac = STOP_ATR * atrPct;
  let weight = RISK_FRAC / stopFrac;
  if (weight > MAX_WEIGHT) weight = MAX_WEIGHT;
  if (weight < MIN_WEIGHT) weight = MIN_WEIGHT;
  let notional = BigInt(Math.floor(Number(equity) * weight));
  const depth = bar.c_depth.length > 0 ? BigInt(bar.c_depth[0]) : 0n;
  if (depth > 0n) {
    const depthCap = BigInt(Math.floor(Number(depth) * IMPACT_CAP));
    if (notional > depthCap) notional = depthCap;
  }
  const weightCap = (BigInt(hello.caps.max_weight_bps) * equity) / 10000n;
  if (notional > weightCap) notional = weightCap;
  if (notional > cash) notional = cash;
  if (notional < minNotional) return [];
  orderSeq++;
  return [{ side: 'buy', client_id: 'b' + orderSeq, symbol, notional_quote_units: notional.toString(), max_slippage_bps: ENTRY_SLIP_BPS }];
}

// ---------------------------------------------------------------- protocol loop
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  if (line.trim() === '') return;
  let msg: { type?: string };
  try {
    msg = JSON.parse(line) as { type?: string };
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg as Hello;
    const s = hello.symbols[0];
    if (s !== undefined) {
      symbol = s.symbol;
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
    }
    quoteScale = hello.capital.quote_scale;
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    let orders: Order[] = [];
    try {
      orders = decide(batch);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') {
    rl.close();
  }
});
