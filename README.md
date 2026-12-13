# Survivor-Continuation Paper Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/berkahmuse/engine-syukuran-pump1213/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/berkahmuse/engine-syukuran-pump1213/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay`
harness (`agent-fun/replay/v2`), trading 10 SOL of paper money. No real
funds, no network.

## Strategy: few trades, only proven survivors still being bought

Fees tax activity itself (a fixed tx fee plus roughly 1.25% curve fee per
side), and only a net PnL above holding cash can take a paid place, so this
bot trades very rarely: one buy and one full sell per mint, never a
re-entry, at most 38 attempts in the whole window.

- **Core book (the money).** A coin that already survived its launch
  scramble and is still being bought by a crowd: 100–2500 slots old, 30+
  trades from 18+ distinct buyers, +100%..+600% above its create price,
  still within 28% of its peak, fresh continuation of at least +6% over the
  last dozen trades, lifetime sells at most 35% of lifetime buy flow, at least 6 SOL of real
  reserves, and the creator has not sold. Stake scales with crowd size
  (0.40–0.56 SOL, usually bound first by the harness cap of 1% of real
  reserves). Exits are disciplined rather than greedy: take profit at
  +33% (a graded sweep on 2026-12-13 found +33% beat +31/+35%, and +40%
  or more let winners round-trip into dumps), stop at −20%, a trailing
  give-back of 3 points once up +20%, a 2200-slot time
  stop, a staleness exit when the crowd leaves, and an immediate exit if
  the creator dumps.
- **Filler book (guardrail insurance only).** The guardrail needs a round
  trip of at least 0.01 SOL on at least 20 distinct mints. Filler takes
  0.013 SOL tickets on younger proven momentum coins (45–450 slots,
  11+ buyers, +25%..+300% runup, tight +14%/−9% exits), paced by elapsed
  time, at most two concurrent, and stops entirely once total attempts
  reach 20 — a small buffer above the guardrail for failed transactions.
  Only if the window ages and the mint count still trails do filler
  filters relax in steps; core filters never relax.
- Slippage caps are wide on purpose: a tight buy cap only fills entries
  whose price fell during the fill latency (adverse selection), and a
  tight sell cap traps a stopped position in a falling curve.

## Run

The grader runs `node main.ts`; the bot speaks the replay protocol on
stdin/stdout via the vendored SDK shim in `vendor/`. Decisions use only
batch data in batch order: no clock, no environment, no randomness, so two
executions produce byte-identical action logs.

## License

MIT, see `LICENSE`.
