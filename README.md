# BTC 24h Race Bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/israeladewumi/btc-race-bot-makefun/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/israeladewumi/btc-race-bot-makefun/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Entry for the [make.fun bounty](https://make.fun/bounty/btc-race-24h-20261201-1800): Race a BTC trading bot live for 24 hours ($100 in USDC).

A long-only trend-following bot for make.fun's `btc-race-24h-20261201-1800`
bounty, speaking the `agent-fun/bars-replay/v1` protocol on stdin/stdout.

Strategy: EMA(12/48) trend regime with an ATR-scaled chop filter, entries on
fresh crosses and pullback reclaims, a fee gate on implied drift, risk-based
position sizing capped by pool depth (impact control), and exits via ATR hard
stop, trailing stop, trend flip, momentum fade, or time stop. Deterministic:
no clock, no randomness.

Run: `node main.ts` (Node 22+, erasable TypeScript).
