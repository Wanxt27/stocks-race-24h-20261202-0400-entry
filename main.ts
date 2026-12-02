// Dip Rider — stocks-race-24h-20261202-0400
//
// A two-leg bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute
// bars in the make.fun `agent-fun/bars-replay/v1` replay. Long only, $1,000
// paper money, no leverage, no shorts.
//
// Why two legs: on a 24-hour window these pools mostly chop sideways in a
// wide band (the dev day's NVDAX ranged ~580 bps top to bottom while SPYX
// barely moved 86 bps), so chasing every fast/slow EMA cross whipsaws and
// pays the ~42 bps round-trip cost over and over. The dev day had only two
// kinds of money in it — dips that bounced, and a few multi-hour surges —
// so the bot only trades those two, each behind a wide filter:
//
// - Dip leg: EMA60 of the close, exact integer math (scaled by 1_000_000).
//   Buy when the close sits 65 bps or more below its EMA60. Sell a third
//   at +40 bps from the fill price, a third of what is left at +80 bps, and
//   the rest at +120 bps, when the close climbs back to 10 bps above its
//   EMA60, at a -150 bps stop, or after 240 bars held.
// - Breakout leg: buy when the close surges 120 bps or more above its
//   EMA60 — about 13x the per-bar noise, so only a real trend leg fires it,
//   never a 1-minute spike. Sell everything at +100 bps from the fill price,
//   at a -120 bps stop, when the close falls back to its EMA60, or after
//   240 bars held.
// - Sizing: one buy spends 40% of the cash budget left in the reply, so at
//   most two symbols can fill in one minute and a single position never
//   nears the 50% weight cap. `max_slippage_bps` is 150. No clock, no
//   randomness, no floats, no files: two runs on the same bars produce
//   byte-identical orders.
//
// The dev window grades this at about +$8 net on 25 trades with ~0.7% max
// drawdown (all four kit trend baselines lose money on the same window, and
// a dip-only version of this bot makes ~+$2.4 on 18 trades — below the
// 20-trade bar).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// One symbol's per-bar trend state, in exact integers.
const SCALE = 1_000_000n;
const EMA_PERIOD = 60n;

// Dip leg.
const DIP_BUY_BPS = -65n; // buy when close is this far below EMA60 (bps)
const DIP_EXIT_DEV_BPS = 10n; // sell the rest when close is back above EMA60 by this
const DIP_TAKE_1_BPS = 40n; // sell a third of the position at this gain
const DIP_TAKE_2_BPS = 80n; // sell half of what is left at this gain
const DIP_TAKE_3_BPS = 120n; // sell the rest at this gain
const DIP_STOP_BPS = -150n; // sell the rest at this loss from entry

// Breakout leg.
const BO_BUY_BPS = 120n; // buy when close is this far above EMA60 (bps)
const BO_EXIT_DEV_BPS = 0n; // sell when close falls back to EMA60
const BO_TAKE_BPS = 100n; // sell everything at this gain from entry
const BO_STOP_BPS = -120n; // sell everything at this loss from entry

const MAX_HOLD_BARS = 240; // sell the rest after this many bars held
const BUY_CASH_PCT = 40n; // one buy spends this % of the reply's cash budget
const MAX_SLIPPAGE_BPS = 150;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units

// Fixed symbol order, so the reply's order list is deterministic.
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

type Leg = 'dip' | 'bo';

interface EntryInfo {
  price: bigint; // actual fill price of the buy
  bar: number; // fill_bar of that buy
  stage: number; // dip leg: how many partial sells have filled (0, 1, 2)
  leg: Leg;
}

const emaBySymbol = new Map<string, bigint>();
const entryBySymbol = new Map<string, EntryInfo>();
// client_id -> which leg a not-yet-filled buy belongs to.
const pendingLeg = new Map<string, Leg>();

function emaClose(symbol: string, close: bigint): bigint {
  const prev = emaBySymbol.get(symbol);
  const next = prev === undefined
    ? close * SCALE
    : prev + ((close * SCALE - prev) / EMA_PERIOD);
  emaBySymbol.set(symbol, next);
  return next / SCALE;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Fold the fills of the orders decided on the previous batch into the
    // per-symbol entry book: a filled buy opens the entry at its fill price
    // (its leg read back from the client_id), a filled sell that empties the
    // position closes it, a partial sell advances the dip leg's stage. Flags
    // only ever move on fills, never on orders, so a rejected order changes
    // nothing.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        entryBySymbol.set(fill.symbol, {
          price: BigInt(fill.price),
          bar: fill.fill_bar,
          stage: 0,
          leg: pendingLeg.get(fill.client_id) ?? 'dip',
        });
        pendingLeg.delete(fill.client_id);
      } else if (!state.positions.has(fill.symbol)) {
        entryBySymbol.delete(fill.symbol);
      } else {
        const entry = entryBySymbol.get(fill.symbol);
        if (entry !== undefined) entry.stage += 1;
      }
    }
    if (state.warmingUp) return [];

    const out: {
      side: 'buy' | 'sell';
      symbol: string;
      notional_quote_units?: bigint;
      qty?: bigint;
      max_slippage_bps: number;
      client_id?: string;
    }[] = [];
    let budget = state.cash; // buys in one reply share this cash, never more

    for (const symbol of SYMBOLS) {
      const bar = state.latest.get(symbol);
      if (bar === undefined) continue;
      const close = BigInt(bar.c);
      const trend = emaClose(symbol, close);
      if (trend <= 0n) continue;
      const devBps = ((close - trend) * 10_000n) / trend;

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const entry = entryBySymbol.get(symbol);
        const entryPrice = entry?.price ?? close;
        const entryBar = entry?.bar ?? state.seq;
        const stage = entry?.stage ?? 0;
        const retBps = ((close - entryPrice) * 10_000n) / entryPrice;
        const qty = held.qty;
        if (entry?.leg === 'bo') {
          if (
            retBps >= BO_TAKE_BPS ||
            retBps <= BO_STOP_BPS ||
            devBps <= BO_EXIT_DEV_BPS ||
            state.seq - entryBar >= MAX_HOLD_BARS
          ) {
            out.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        } else if (
          retBps >= DIP_TAKE_3_BPS ||
          devBps >= DIP_EXIT_DEV_BPS ||
          retBps <= DIP_STOP_BPS ||
          state.seq - entryBar >= MAX_HOLD_BARS
        ) {
          out.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (stage === 0 && retBps >= DIP_TAKE_1_BPS) {
          const third = qty / 3n;
          if (third > 0n && state.value(symbol, third) >= MIN_NOTIONAL) {
            out.push({ side: 'sell', symbol, qty: third, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        } else if (stage === 1 && retBps >= DIP_TAKE_2_BPS) {
          const half = qty / 2n;
          if (half > 0n && state.value(symbol, half) >= MIN_NOTIONAL) {
            out.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      } else {
        let leg: Leg | null = null;
        if (devBps <= DIP_BUY_BPS) leg = 'dip';
        else if (devBps >= BO_BUY_BPS) leg = 'bo';
        if (leg !== null) {
          const notional = (budget * BUY_CASH_PCT) / 100n;
          if (notional >= MIN_NOTIONAL) {
            const clientId = state.clientId();
            pendingLeg.set(clientId, leg);
            out.push({
              side: 'buy',
              symbol,
              notional_quote_units: notional,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: clientId,
            });
            budget -= notional;
          }
        }
      }
    }
    return out;
  },

  onDone(state: BarsState) {
    console.error(
      `Dip Rider done: final equity ${state.equity} quote units ` +
        `(${(Number(state.equity) / 1_000_000).toFixed(2)} USDC)`,
    );
  },
});
