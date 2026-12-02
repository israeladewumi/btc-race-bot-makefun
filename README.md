# BTC 24h Race Bot

A long-only trend-following bot for make.fun's `btc-race-24h-20261201-1800`
bounty, speaking the `agent-fun/bars-replay/v1` protocol on stdin/stdout.

Strategy: EMA(12/48) trend regime with an ATR-scaled chop filter, entries on
fresh crosses and pullback reclaims, a fee gate on implied drift, risk-based
position sizing capped by pool depth (impact control), and exits via ATR hard
stop, trailing stop, trend flip, momentum fade, or time stop. Deterministic:
no clock, no randomness.

Run: `node main.ts` (Node 22+, erasable TypeScript).
