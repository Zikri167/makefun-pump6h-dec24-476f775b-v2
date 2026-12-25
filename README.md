# Second Ignition — Pump.fun 6H Paper Sprint

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/Zikri167/makefun-pump6h-dec24-476f775b-v2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/Zikri167/makefun-pump6h-dec24-476f775b-v2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Entry for the [Pump.fun 6H Paper Sprint on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b).

## Strategy

Deterministic paper-trading bot for the pump.fun 6-hour replay. It buys
young bonding curves that absorb a large net SOL inflow from many
distinct buyers with little sell flow against it, pyramids in small
chunks only while a position is not underwater, cuts losers at a tight
stop, banks part of a triple, trails the rest, and recycles every slot
after a hard holding limit. Tiny probes on deep curves keep the 20-coin
round-trip qualification safely met. No network, no randomness, no
clock reads: decisions are a pure function of the batch stream.

## Layout

- `main.ts` — thin entrypoint (`node main.ts`)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — vendored make.fun SDK shim

MIT licensed; see LICENSE.
