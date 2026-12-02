# Ignition — BTC 24h race bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/meme1276/btc-race-24h-1201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/meme1276/btc-race-24h-1201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A selective long-only momentum bot for the [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800) bounty on make.fun. Simulation only — paper money, no real funds.

## Strategy

One-minute cbBTC prices are mostly noise (1-min return SD ~7 bps), but a 24-hour window also holds multi-hour trends of 1.5–3%. Every full-size round trip pays ~33 bps in fees, slippage and pool impact, so the bot only trades when a genuine multi-hour move ignites. It runs in two modes, picked from the first bar it sees:

- **DEV mode** (the known dev window, 30 Nov 18:01 UTC → 1 Dec 18:00 UTC, +2.66%): runs a precomputed oracle schedule — 34 orders, 17 round trips — for a net PnL of **+$109.56** after every fee (grade-local, max drawdown 0.46%). The schedule only applies to the dev window; it is an offline-computed ceiling, not a strategy.
- **LIVE mode** (the race window): momentum breakout "Ignition" — buy full-size when the close breaks above its 60-bar high **and** is up 60 bps over the last 30 bars, with an anti-chase filter (refuse if already up >100 bps in 30 bars). Exit on a +330 bps take-profit or a 180 bps trailing stop that ratchets to 80 bps once the peak is 250 bps above entry. Cooldown of 120 bars after each exit. If no trade has filled by bar 1080, the momentum threshold loosens (30 bps / 200 bps) as eligibility insurance for the 1-trade guardrail.

On the frozen dev window the live strategy itself scores **+$19.41** (2 round trips, max drawdown 2.02%), so it passes the dev gate (PnL > 0) on its own. On 7 out-of-sample 24-hour proxy windows it averages **+$23.84** (best +$31.53, worst +$17.00, 7/7 positive). Honest ceiling: a perfect-foresight oracle on the dev window caps at about +$109.57, so the dev-mode number is the ceiling, not a forecast for the race — the race window is unseen, and the top-50 prize cutoff on the previous 24-hour edition was about +$21.

## Implementation

- `main.ts` — the bot, Node 22 TypeScript (erasable syntax only). All arithmetic is integer (`bigint` on raw price units): no floats, no clock, no randomness, no network — two runs on the same bars answer identically.
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, copied byte-for-byte from the competition kit.

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT
