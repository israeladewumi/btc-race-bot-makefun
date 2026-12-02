// BTC 24h race bot — agent-fun/bars-replay/v1, long only, one symbol (CBBTC).
//
// Strategy: slow regime participation. On a thin-pool 1-minute market, fast
// crossovers churn to death on fees (the house ema-cross loses heavily on the
// dev window); the money is in holding through multi-hour trends and sitting
// out everything else.
//   - Trend: EMA(60) above EMA(240), price above EMA(240), 240-bar return > 0.
//   - Entry: a fresh EMA cross up, a pullback reclaim (dip under EMA(60) inside
//     the trend, close back above within 20 bars), or a momentum thrust
//     (30-bar return > 0.2% with price above EMA(60)).
//   - Sizing: 85% of equity, capped by pool depth so our own impact stays
//     under ~20 bps; entries skipped in spike regimes (ATR14 > 0.25% of price).
//   - Exits: -1.0% hard stop (then a 60-bar cooldown), -1.5% trailing stop
//     under the peak close, trend flip (EMA60 under EMA240, debounced), or a
//     close under EMA(240). Minimum hold 30 bars for trend exits.
//   - Discipline: at most 6 round trips, 20-bar cooldown after a normal exit,
//     no new entries in the last 55 bars of the 1,440-bar window.
//
// Deterministic: pure float math on bar data. No clock, no randomness, no I/O
// beyond the protocol lines on stdin/stdout.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters
const FAST_SPAN = 60;
const SLOW_SPAN = 240;
const ATR_SPAN = 14;
const MIN_BARS = 90; // bars of history before any trade
const DIP_WINDOW = 20; // max bars under EMA(60) for a pullback reclaim
const MOM30_MIN = 0.002; // 30-bar return for a momentum-thrust entry
const ATR_GATE = 0.0025; // skip entries when ATR14 exceeds this share of price
const HARD_STOP = 0.01; // exit 1.0% under entry
const TRAIL_PCT = 0.015; // exit 1.5% under the peak close
const MIN_HOLD = 30; // bars before trend exits can fire
const COOLDOWN_BARS = 20;
const HARD_COOLDOWN_BARS = 60; // after a hard-stop exit
const MAX_ROUND_TRIPS = 6;
const LAST_ENTRY_SEQ = 1385; // window is 1,440 bars; entries fill next open
const WEIGHT = 0.85; // of equity
const IMPACT_CAP = 0.002; // notional <= depth * this  (~20 bps impact)
const ENTRY_SLIP_BPS = 60;
const HARD_EXIT_SLIP_BPS = 250;
const TRAIL_EXIT_SLIP_BPS = 200;
const TREND_EXIT_SLIP_BPS = 150;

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
/** EMA seeded at the first close, so long spans are usable early. */
class Ema {
  private span: number;
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  step(x: number): void {
    if (this.value === null) {
      this.value = x;
      return;
    }
    this.value += (2 / (this.span + 1)) * (x - this.value);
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
  if (closes.length > 600) closes.shift();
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
  if (batch.seq < MIN_BARS) return [];

  const gap = fast.value - slow.value;
  const gapPrev = prevGap;
  prevGap = gap;
  const retLong = retBack(SLOW_SPAN);
  const trendUp = gap > 0 && c > slow.value && (retLong === null || retLong > 0);
  const belowNow = c < fast.value;
  let reclaim = false;
  if (trendUp && belowNow) {
    barsBelowFast++;
  } else {
    if (trendUp && !belowNow && barsBelowFast >= 1 && barsBelowFast <= DIP_WINDOW) reclaim = true;
    barsBelowFast = 0;
  }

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
        entrySeq: batch.seq,
        peakClose: c,
      };
    }
    if (c > trade.peakClose) trade.peakClose = c;
    const held = batch.seq - trade.entrySeq;
    let exitSlip: number | null = null;
    let hard = false;
    if (c <= trade.entryPrice * (1 - HARD_STOP)) {
      exitSlip = HARD_EXIT_SLIP_BPS;
      hard = true;
    } else if (c <= trade.peakClose * (1 - TRAIL_PCT)) {
      exitSlip = TRAIL_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && gap < 0 && gapPrev !== null && gapPrev < 0) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    } else if (held >= MIN_HOLD && c < slow.value) {
      exitSlip = TREND_EXIT_SLIP_BPS;
    }
    if (exitSlip !== null) {
      trade = null;
      roundTrips++;
      cooldownUntil = batch.seq + (hard ? HARD_COOLDOWN_BARS : COOLDOWN_BARS);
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
  if (!trendUp) return [];
  if (atr.value / c > ATR_GATE) return [];
  const crossUp = gapPrev !== null && gapPrev <= 0 && gap > 0;
  const ret30 = retBack(30);
  const thrust = c > fast.value && ret30 !== null && ret30 > MOM30_MIN;
  if (!crossUp && !reclaim && !thrust) return [];

  // Size: fixed equity weight, depth-capped, weight-cap-capped, cash-capped.
  let notional = BigInt(Math.floor(Number(equity) * WEIGHT));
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
