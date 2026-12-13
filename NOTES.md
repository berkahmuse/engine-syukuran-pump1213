# Grade record — fixer session 2026-12-13

Local grade with the official kit harness (`grade-local --driver process`;
docker is not installed on this machine, so the kit's process driver was
used — same replay, unisolated, no image digest recorded).

Baseline as shipped (d223e9c, core TP +35%): net PnL +0.543302708 SOL,
28 counted round-trip mints, max drawdown 0.7889561%, compliant.

Tuning sweep in this session (each variant graded on the full dev window):
core TP +25% -> +0.449751913 SOL; +31% -> +0.555496712; +33% ->
+0.571650523; +35% -> +0.543302708; +40% -> -0.027191761; +50% ->
-0.026444815. A core stop at -15% instead of -20% changed nothing (no
core trade reached that band). Shipped: CORE_TP = 0.33.

Final shipped grade (re-graded after commit, twice, byte-identical
action logs):
- Net PnL: +0.571650523 SOL (+571,650,523 lamports).
- Guardrail: 28 counted round-trip mints (bar: >= 20, buy >= 0.01 SOL).
- Max drawdown: 0.7909361% (bar: <= 50%).
- Round trips 28, fills 56, win rate 35.7%, fees 0.079288879 SOL.
- Concentration: top 3 coins are 67.1% of gains, but net PnL without
  them is still +0.150533518 SOL — the book is not one coin deep.
- This is the strongest of the three sibling entries on the dev window
  (berkahmuse -0.025 SOL, berkahmuse-2 -0.102 SOL after their fixes).

## Rewrite record — builder session 2026-12-13 (evening)

The original builder session was lost, so `main.ts` was rewritten from
scratch in this session from the strategy spec in README.md (core-book
stake 0.40–0.56 SOL, CORE_TP 0.33), without copying the previous code.
First graded draft (recent-window flow balance, no core pacing):
-0.254139020 SOL, 38 round trips. A graded parameter sweep on the full
dev window then moved, one change at a time: lifetime (not recent)
sell/buy flow balance, core pacing, a 0.20 SOL cap floor, stale exit
180 slots, trailing give-back 0.03 after arming at +20%, sell-share
ceiling 0.35, core age up to 2500 slots, min trades 30, time stop
2200 slots, and filler attempt ceiling 20 (leaving room for late core
entries). Each step was kept only when the grade improved.

Final shipped grade (`grade-local --driver process --worktree`, run
twice, identical): net PnL +0.592467362 SOL (+592,467,362 lamports),
35 counted round-trip mints, max drawdown 1.7140497%, deterministic (the harness runs the bot twice and the
action logs match). This clears the previous shipped +0.571650523 SOL.
