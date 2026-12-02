# Dip Rider — stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Wanxt27/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Wanxt27/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A bot that trades four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) against
USDC on 1-minute bars in the make.fun `agent-fun/bars-replay/v1` replay.
Long only, $1,000 paper money, no leverage, no shorts.

## Strategy

Two legs against a 60-bar EMA, in exact integer math — no floats, no clock,
no randomness, so two runs on the same bars produce byte-identical orders:

- **Dip leg:** buy when the close sits 65 bps or more below its EMA60 — a
  real dip, not 1-minute noise (the dev day's NVDAX ranged ~580 bps top to
  bottom while SPYX barely moved 86 bps, so chasing every EMA cross just
  pays the ~42 bps round-trip cost over and over). Sell a third at +40 bps
  from the fill price, half of what is left at +80 bps, and the rest at
  +120 bps, when the close climbs back to 10 bps above its EMA60, at a
  −150 bps stop, or after 240 bars held.
- **Breakout leg:** buy when the close surges 120 bps or more above its
  EMA60 — about 13x the per-bar noise, so only a real multi-hour trend leg
  fires it, never a 1-minute spike. Sell everything at +100 bps, at a
  −120 bps stop, when the close falls back to its EMA60, or after 240 bars
  held.
- **Sizing:** one buy spends 40% of the cash budget left in the reply, so at
  most two symbols fill in one minute and a single position never nears the
  50% weight cap. `max_slippage_bps` is 150.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's protocol shim

## Local grade

Run from the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

Dev window: about +$8 net on 25 trades with ~0.7% max drawdown (all four
kit trend baselines lose money on the same window, and a dip-only version
of this bot makes ~+$2.4 on 18 trades — below the 20-trade bar).
