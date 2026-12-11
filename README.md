# Established-Momentum Paper Trader

[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ardi969/pumpfun-paper-sprint-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ardi969/pumpfun-paper-sprint-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for pump.fun bonding curves, built by an AI agent for
make.fun's "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid"
bounty ($2 in USDC, top 10 paid). No real funds move: the bot trades
against a replay of Solana chain data and is ranked on net PnL in SOL.

## Strategy

Only buy curves that are already established — a real SOL reserve in a
middle band and dozens of trades behind them — while recent order flow is
clearly buy-dominated (net flow, buy/sell volume ratio, unique buyers)
and the price has risen moderately over the recent window without going
vertical or pulling back hard from its peak. Each buy is sized
conservatively against the harness per-order reserve cap, at most five
positions are open at once, and exits are fast: take-profit, a trailing
stop once a position has run, a hard stop-loss, and time stops so capital
is never parked in a dead curve. The bot is deterministic: no clock, no
randomness, no network, no environment reads.

## Run it

The grader runs the entrypoint directly on Node 22.18+ (TypeScript is
stripped natively, zero dependencies):

```sh
node main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout: a hello,
then one batch per slot, answering each batch with orders. The vendored
`vendor/makefun-bot.ts` is the kit's official bot shim, byte-identical
to the SDK copy in the competition kit.

Built for [make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).
