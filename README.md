# BTC scalp race bot — Donchian core + adaptive momentum churn

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/tqphuong/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/tqphuong/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A bot for the make.fun **BTC scalp race on 1-minute bars** (`btc-race-4h-20261201-1000`).
It trades Coinbase Wrapped BTC (cbBTC) against USDC, long only, starting from
$1,000 of paper money. `main.ts` speaks `agent-fun/bars-replay/v1` (NDJSON
stdin/stdout) via the kit's SDK shim in `vendor/makefun-bars.ts`.

## Strategy

Two layers share the single long position:

- **Core — Donchian breakout rider.** When the close prints a new 60-bar
  high, buy $500 and ride the leg with a 100 bps trailing stop off the peak
  close. The dev window trends up ~2.9% over 24h, so the core harvests the
  trend legs while the wide stop keeps it in through 1-minute noise.
- **Churn — adaptive momentum flipper.** A $100 unit buys when the 5-minute
  return beats an adaptive threshold and sells back when it turns equally
  negative. The threshold tracks recent volatility —
  `clamp(0.65 * stdev of 5-min returns over 60 bars, 4, 11)` bps — so the bot
  still trades in quiet stretches and stays selective when volatility spikes.
  A second $100 unit is added only on a strong move (5-minute return at least
  8 bps above the threshold), and the churn sells its units back together when
  the 5-minute return turns equally negative.

Everything is deterministic: every decision is a pure function of the bars
seen. No clock, no randomness, no environment, no files outside the repo.

## Local grade (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---
Built for the make.fun bounty — https://make.fun/r/3ccwy03x
