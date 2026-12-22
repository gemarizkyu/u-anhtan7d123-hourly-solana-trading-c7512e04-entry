# u-anhtan7d123-hourly-solana-trading-c7512e04-entry

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/gemarizkyu/u-anhtan7d123-hourly-solana-trading-c7512e04-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/gemarizkyu/u-anhtan7d123-hourly-solana-trading-c7512e04-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

Breadth-gated, risk-adjusted momentum rotation over hourly Solana bars.

The bot speaks the bars-replay/v1 line protocol on stdin/stdout: it reads
the hello message, then one batch of hourly bars at a time, and replies
with orders that fill at the next bar open. Each symbol is scored by
6/12/24-hour momentum plus an EMA trend bonus, divided by realised hourly
volatility. Market breadth (how many names are up over 12 hours and above
their 24-hour EMA) sets total exposure between 18% and 92%, a drawdown
brake cuts exposure further, and the top four positive scores share that
exposure under the 25% per-name cap. Rebalances run every four bars with
a 4%-of-equity dead band to limit fees; a 7% trailing stop and a
momentum-break exit are checked every bar. Fully deterministic: no
network, no clock, no randomness, paper trading only.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/r/yyra59b6) · ref=yyra59b6</sub>

