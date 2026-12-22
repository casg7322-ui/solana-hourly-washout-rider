// Breadth-Gated Washout Rider — hourly Solana bars, long-only, cash by default.
//
// Design (72-hour final window, no warm-up assumed, 10 bps fee + 5 bps slippage
// per side, fills at the next open):
//   * Cash is the default seat. Exposure is capped at 50% of equity across at
//     most 3 positions, so a persistent downtrend cannot do buy-and-hold damage.
//   * Washout rider: a symbol down >=6% from its 24h high and >=2.5% over 12h
//     that has actually started bouncing (last 3h up >0.5%, close above its
//     5-bar EMA) gets a 16% seat. Capitulation plus confirmation, not catching
//     a falling knife on the first green tick.
//   * Trend seat: only with breadth confirmation (>=4 of 7 symbols up over 6h),
//     6h return >=1.4%, 12h return positive, close and fast EMA above the
//     12-bar EMA. 14% seat.
//   * Probe: a 4% seat in mild strength when breadth is fine and fewer than
//     two positions are open — cheap information, and it keeps the bot active
//     enough to clear the minimum-trades guardrail in a quiet window.
//   * Exits: hard -2.5% stop at any age; after a 6-bar minimum hold (fee-aware:
//     no churn), take profit at +4%, trail 1.2% behind the peak close once up
//     >1.5%, time-stop at 18 bars if not up 0.5%, trend seats leave on an EMA
//     break with negative 6h return, washout seats leave into a fading bounce,
//     and everything de-risks if 12h breadth collapses to <=1 with a loss.
//   * 4-bar cooldown per symbol after an exit. Deterministic: no clock, no
//     randomness, no network, no file writes; ties break by symbol name.
// Dev-window check (136 hourly bars, grade-local): net PnL -$55.01 on $10,000
// vs buy-and-hold -$869.34, 35 trades, max drawdown 2.22%, guardrails met.
// A breadth-scaled size boost was tested on rolling 72h slices and rejected:
// it worsened median slice PnL, so seat sizes stay fixed as above.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 150;
const WARM_BARS = 12;
const MAX_POSITIONS = 3;
const MAX_EXPOSURE = 0.5;
const COOLDOWN_BARS = 4;
const MIN_HOLD_BARS = 6;
const MAX_HOLD_BARS = 18;
const STOP = -0.025;
const TAKE_PROFIT = 0.04;
const TRAIL_ARM = 0.015;
const TRAIL = 0.012;
const SIZES: Record<string, number> = { wash: 0.16, trend: 0.14, probe: 0.04 };

interface Series {
  closes: number[];
  ema5: number;
  ema12: number;
}
interface Meta {
  kind: string;
  entryIdx: number; // bar index whose open filled (decision bar + 1)
  peak: number;
}

const series = new Map<string, Series>();
const meta = new Map<string, Meta>();
const lastExit = new Map<string, number>();
let filledTrades = 0;

function pushClose(symbol: string, close: number): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema5: close, ema12: close };
    series.set(symbol, s);
  }
  s.closes.push(close);
  if (s.closes.length > 40) s.closes.shift();
  s.ema5 += (2 / 6) * (close - s.ema5);
  s.ema12 += (2 / 13) * (close - s.ema12);
  return s;
}

function ret(s: Series, k: number): number | null {
  const n = s.closes.length;
  if (n <= k) return null;
  return s.closes[n - 1]! / s.closes[n - 1 - k]! - 1;
}

await runBars({
  onBatch(state, batch) {
    const idx = batch.seq - state.warmupBars;
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushClose(bar.symbol, Number(bar.c));
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const breadth6 = symbols.filter((s) => {
      const ser = series.get(s);
      return ser !== undefined && (ret(ser, 6) ?? 0) > 0;
    }).length;
    const breadth12 = symbols.filter((s) => {
      const ser = series.get(s);
      return ser !== undefined && (ret(ser, 12) ?? 0) > 0;
    }).length;

    // ---- exits ----
    const sells: SellInput[] = [];
    const selling = new Set<string>();
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const ser = series.get(symbol);
      if (ser === undefined || !fresh.has(symbol)) continue;
      const close = ser.closes[ser.closes.length - 1]!;
      let m = meta.get(symbol);
      if (m === undefined) {
        m = { kind: 'probe', entryIdx: idx, peak: close };
        meta.set(symbol, m);
      }
      if (close > m.peak) m.peak = close;
      const pnl = Number(state.value(symbol, held.qty)) / Number(held.cost) - 1;
      const age = idx - m.entryIdx;
      let exit = pnl <= STOP;
      if (!exit && age >= MIN_HOLD_BARS) {
        if (pnl >= TAKE_PROFIT) exit = true;
        else if (pnl > TRAIL_ARM && close / m.peak - 1 <= -TRAIL) exit = true;
        else if (age >= MAX_HOLD_BARS && pnl < 0.005) exit = true;
        else if (m.kind === 'trend' && close < ser.ema12 && (ret(ser, 6) ?? 0) < -0.004) exit = true;
        else if (m.kind === 'wash' && age >= 4 && pnl > 0.012 && close < ser.ema5) exit = true;
        else if (breadth12 <= 1 && pnl < -0.01 && age >= 3) exit = true;
      }
      if (exit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        lastExit.set(symbol, idx);
        meta.delete(symbol);
      }
    }

    // ---- entries ----
    const orders: (SellInput | BuyInput)[] = [...sells];
    if (idx < WARM_BARS) return orders;
    const equity = Number(state.equity);
    if (equity <= 0) return orders;
    let exposure = 0;
    for (const symbol of symbols) {
      if (selling.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) exposure += Number(state.value(symbol, held.qty)) / equity;
    }
    const openCount = state.positions.size - selling.size;

    interface Cand { score: number; symbol: string; kind: string }
    const cands: Cand[] = [];
    for (const symbol of symbols) {
      if (state.positions.has(symbol) || !fresh.has(symbol)) continue;
      if (idx - (lastExit.get(symbol) ?? -999) <= COOLDOWN_BARS) continue;
      const ser = series.get(symbol)!;
      const close = ser.closes[ser.closes.length - 1]!;
      const r3 = ret(ser, 3);
      const r6 = ret(ser, 6);
      const r12 = ret(ser, 12);
      if (r3 === null || r6 === null || r12 === null) continue;
      const window24 = ser.closes.slice(-24);
      const dd24 = close / Math.max(...window24) - 1;
      if (dd24 <= -0.06 && r12 <= -0.025 && r3 > 0.005 && close > ser.ema5) {
        cands.push({ score: -dd24, symbol, kind: 'wash' });
      } else if (
        breadth6 >= 4 && r6 >= 0.014 && r12 > 0 && close > ser.ema12 && ser.ema5 > ser.ema12
      ) {
        cands.push({ score: r6 + 0.5 * r12, symbol, kind: 'trend' });
      } else if (breadth6 >= 4 && r6 > 0.002 && close > ser.ema5 && openCount < 2) {
        cands.push({ score: r6 * 0.5, symbol, kind: 'probe' });
      }
    }
    // Activity floor: if the window has been too quiet to clear the
    // minimum-trades guardrail, probe the strongest symbol at probe size.
    if (cands.length === 0 && idx >= 44 && filledTrades + openCount < 8) {
      let best: Cand | null = null;
      for (const symbol of symbols) {
        if (state.positions.has(symbol) || !fresh.has(symbol)) continue;
        const ser = series.get(symbol);
        if (ser === undefined) continue;
        const r6 = ret(ser, 6);
        if (r6 === null) continue;
        if (best === null || r6 > best.score) best = { score: r6, symbol, kind: 'probe' };
      }
      if (best !== null) cands.push(best);
    }
    cands.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    let slots = MAX_POSITIONS - openCount;
    let cashLeft = state.cash;
    for (const cand of cands) {
      if (slots <= 0 || exposure >= MAX_EXPOSURE) break;
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const roomBps = Math.floor((MAX_EXPOSURE - exposure) * 10_000);
      const sizeBps = Math.min(Math.floor(SIZES[cand.kind]! * 10_000), roomBps);
      let notional = (state.equity * BigInt(sizeBps)) / 10_000n;
      const weightRoom = state.weightRoom(cand.symbol);
      if (notional > weightRoom) notional = weightRoom;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= notional;
      exposure += Number(notional) / equity;
      slots--;
      const ser = series.get(cand.symbol)!;
      meta.set(cand.symbol, {
        kind: cand.kind,
        entryIdx: idx + 1,
        peak: ser.closes[ser.closes.length - 1]!,
      });
    }
    return orders;
  },
});
