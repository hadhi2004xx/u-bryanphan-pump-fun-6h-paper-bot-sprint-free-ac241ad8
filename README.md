# Surge Pyramid — Pump.fun 6H Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hadhi2004xx/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hadhi2004xx/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun. It trades 10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay, ranked by net PnL.

## Strategy

**Tape-anchored surge entry + reserve-scaled pyramid + pre-graduation harvest.**

A curve's price is a deterministic function of its real SOL reserve (ratio about `((30+rq)/30)^2`, graduation at rq = 85.005 SOL = 14.7x the create price). The bot:

1. **Enters on a tape surge** — net SOL inflow over a 60-slot window, at least 8 distinct buyers, price near its window high with accelerating flow, real reserve between 1 and 10 SOL, at least 100 slots old, creator not sold.
2. **Pyramids the 1%-of-reserve cap every batch** while reserves keep growing and flow stays positive, up to 3 SOL per position. Size into runners is what pays; false starts cost little.
3. **Exits with discipline** — 10% stop loss, 35% trailing stop once up 20%, partial take-profit at +150%, flow-fade exit, 1200-slot max hold, and a pre-graduation harvest (sell half at rq >= 70 SOL, all at rq >= 82 SOL).
4. **Slot-capped breadth** — at most 5 open positions, at most 16 orders per batch, every round trip at least 0.01 SOL, plus an equity drawdown guard that pauses new entries past a 20% peak-to-current drop.

## Running it

The grader runs `node main.ts` on Node 22 (type stripping, no build, no install). The
only dependency is the vendored protocol shim in `vendor/` (a byte-identical copy of the
kit's `sdk/ts/makefun-bot.ts`). Standard library only, no network, no clock, no randomness.

```sh
node main.ts
```

## Files

- `main.ts` — the whole strategy (entry, pyramid, exits, guards).
- `vendor/makefun-bot.ts` — the agent-fun/replay/v2 protocol shim.
- `.makefun/owner.json` — claim file naming the payout wallet.

## License

MIT. See [LICENSE](LICENSE).
