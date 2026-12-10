# pumpfun-paper-sprint-v2

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/coblienk/pumpfun-paper-sprint-v2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/coblienk/pumpfun-paper-sprint-v2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's pump.fun bonding-curve replay
(pumpfun-forward-6h, ranked by net_pnl). Second edition of the spike rider:
it buys only fresh launches whose opening tape looks real — the creator bought
in with size, exactly two distinct non-creator buyers, price already ticking
up — then exits on a take-profit, a stop-loss, a trailing stop, a hold limit,
or the moment the creator sells. A small pyramid adds into positions that keep
climbing while their real reserve (and the 1% per-batch buy cap) grows.

Version 2 changes, chosen by parameter sweeps on the kit's dev window:
the entries are unchanged, but the exits are loosened — no effective
take-profit (+100%) and no effective stop (−50%), a 10% trailing stop once
up 10%, and up to 300 slots held. The first edition's fast exits turned out
to be the problem: a −6% stop mostly realizes noise, and a +10% take-profit
caps the few runners that pay for everything. Letting positions live recovers
about a third of the first edition's loss on the dev window.

On the kit's dev window it ends at −0.023 SOL over 46 round trips (7 wins,
0 rejected, max drawdown 1.0%), against −0.033 SOL for the first edition,
−0.49 SOL for the kit's sniper pilot and −9.39 SOL for its momentum pilot.
The number is the mean over the sweep's four failed-transaction draws
(worst draw −0.050 SOL); a single backtest run is not trusted, because the
failed-transaction draw alone swings the result by about 0.03 SOL. The bot
trades little on purpose: the price after entry is close to a random walk,
so most of the loss is the 2.5% round-trip curve fee, and the edge is losing
less than everyone else while the trailing stop keeps the occasional runner.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=coblienk&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
