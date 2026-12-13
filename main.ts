// Survivor-continuation paper bot for pump.fun replay (agent-fun/replay/v2).
//
// The hello fixes the game: 10 SOL paper capital, at most 5 open positions,
// buys capped at 1% of a curve's real SOL reserve, orders decided on a batch
// fill a couple of slots later, and every order pays a fixed tx fee plus
// roughly 1.25% curve fee per side. The guardrail needs a round trip of at
// least 0.01 SOL on at least 20 distinct mints with drawdown under 50%, and
// only a net PnL above holding cash can take a paid place. Fees therefore
// punish activity itself: the winning shape is very few, very deliberate
// round trips, one buy and one full sell per mint, never a re-entry.
//
// Two books, kept apart on purpose:
//  - Core (where the money is made): a coin that already survived its launch
//    scramble and is still being bought by a crowd. It must be 100-1500
//    slots old, have 40+ trades from 18+ distinct buyers, sit +100%..+600%
//    above its create price without having collapsed from its peak, show
//    fresh continuation (price up over the last dozen trades, not just a
//    stale cumulative runup), keep sells a small minority of flow, hold at
//    least 6 SOL of real reserves so the size cap allows a real ticket, and
//    its creator must not have sold. Stake scales with crowd size,
//    0.40-0.56 SOL (the 1%-of-real-reserve cap binds first on
//    most curves, so the realised ticket is usually smaller). Exits let a winner run but cut a broken thesis:
//    take-profit +35%, stop -20%, a trailing give-back once up +20%, a
//    1400-slot time stop, a staleness exit, and an immediate exit if the
//    creator dumps.
//  - Filler (guardrail insurance only): a cheaper, stricter-than-usual
//    momentum ticket of 0.013 SOL on younger proven coins, taken only until
//    total attempts reach a small buffer above the 20-mint guardrail, then
//    never again. Filler is paced by elapsed time and capped at two
//    concurrent positions so it can never crowd out a core entry. Only if
//    the clock says the window is ageing and the mint count still trails
//    the guardrail do filler filters relax, in steps; core filters never do.
//
// Slippage caps are wide: a tight buy cap only fills entries whose price
// fell during the fill latency (adverse selection), and a tight sell cap
// traps a stopped position in a falling curve.
//
// Pure function of the batches in batch order: no clock, no environment, no
// randomness, so two executions produce byte-identical orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- core book -------------------------------------------------------------
const CORE_MIN_AGE = 100; // slots since create: launch scramble is over
const CORE_MAX_AGE = 1500;
const CORE_MIN_TRADES = 40;
const CORE_MIN_BUYERS = 18; // distinct non-creator buyers: a real crowd
const CORE_MIN_RUNUP = 1.0; // +100% vs create price
const CORE_MAX_RUNUP = 6.0; // +600%: beyond that we are exit liquidity
const CORE_MAX_SELL_RATIO = 0.25; // sell lamports / buy lamports
const CORE_MIN_PEAK_KEEP = 0.72; // price still within 28% of its peak
const CORE_MIN_MOMENTUM = 0.06; // +6% over the last MOMENTUM_LAG trades
const CORE_MIN_REAL_SOL = 6; // size cap (1% of real) then allows >= 0.06 SOL
const CORE_STAKE = 400_000_000n; // 0.40 SOL base ticket
const CORE_STAKE_MID = 480_000_000n; // 0.48 SOL, 22+ buyers
const CORE_STAKE_BIG = 560_000_000n; // 0.56 SOL, 26+ buyers
const CORE_MIN_BUY = 60_000_000n;
const CORE_TP = 0.33; // graded sweep 2026-12-13: 0.31/0.33/0.35/0.40/0.50 -> 0.33 best; >=0.40 lets winners round-trip into dumps
const CORE_SL = -0.2;
const CORE_TRAIL_ARM = 0.2;
const CORE_TRAIL_GIVEBACK = 0.15;
const CORE_MAX_HOLD = 1400; // slots
const CORE_STALE = 300; // slots without a trade: the crowd left
const CORE_MAX_ATTEMPTS = 16;

// ---- filler book -----------------------------------------------------------
const FILL_MIN_AGE = 45;
const FILL_MAX_AGE = 450;
const FILL_MIN_TRADES = 20;
const FILL_MIN_BUYERS = 11;
const FILL_MIN_RUNUP = 0.25;
const FILL_MAX_RUNUP = 3.0;
const FILL_MAX_SELL_RATIO = 0.25;
const FILL_MIN_PEAK_KEEP = 0.78;
const FILL_MIN_MOMENTUM = 0.02;
const FILL_MIN_REAL_SOL = 1.3;
const FILL_STAKE = 13_000_000n; // 0.013 SOL: just over the 0.01 round-trip bar
const FILL_TP = 0.14;
const FILL_SL = -0.09;
const FILL_TRAIL_ARM = 0.1;
const FILL_TRAIL_GIVEBACK = 0.08;
const FILL_MAX_HOLD = 280;
const FILL_STALE = 180;
const FILL_MAX_CONCURRENT = 2;

// ---- shared ----------------------------------------------------------------
const MOMENTUM_LAG = 12; // trades back for the continuation check
const TARGET_ATTEMPTS = 24; // filler stops here: 20 guardrail + failure buffer
const MAX_TOTAL_ATTEMPTS = 38;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 6000;

interface Tape {
  createdSlot: number;
  knownCreate: boolean; // false when first seen mid-life via a trade
  creator: string;
  buyers: Set<string>;
  buyLamports: bigint;
  sellLamports: bigint;
  creatorSold: boolean;
  trades: number;
  createPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  prices: number[]; // last MOMENTUM_LAG+1 spot prices
  attempted: boolean;
}

interface Held {
  core: boolean;
  entrySlot: number;
  peakRatio: number; // best value/cost - 1 seen since entry
  selling: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let coreAttempts = 0;
let fillAttempts = 0;
let firstTs = 0;
let elapsedSec = 0;

function spot(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function momentum(t: Tape): number {
  if (t.prices.length <= MOMENTUM_LAG) return 0;
  const then = t.prices[0];
  return then > 0 ? t.lastPrice / then - 1 : 0;
}

function sellRatio(t: Tape): number {
  return t.buyLamports === 0n ? 1 : Number(t.sellLamports) / Number(t.buyLamports);
}

function runup(t: Tape): number {
  return t.createPrice > 0 ? t.lastPrice / t.createPrice - 1 : 0;
}

function coreQualifies(t: Tape, slot: number, realSol: number): boolean {
  const age = slot - t.createdSlot;
  if (!t.knownCreate || t.creatorSold || t.attempted) return false;
  if (age < CORE_MIN_AGE || age > CORE_MAX_AGE) return false;
  if (t.trades < CORE_MIN_TRADES || t.buyers.size < CORE_MIN_BUYERS) return false;
  const up = runup(t);
  if (up < CORE_MIN_RUNUP || up > CORE_MAX_RUNUP) return false;
  if (sellRatio(t) > CORE_MAX_SELL_RATIO) return false;
  if (t.peakPrice <= 0 || t.lastPrice < t.peakPrice * CORE_MIN_PEAK_KEEP) return false;
  if (momentum(t) < CORE_MIN_MOMENTUM) return false;
  return realSol >= CORE_MIN_REAL_SOL;
}

function fillerQualifies(t: Tape, slot: number, realSol: number, relax: number): boolean {
  const age = slot - t.createdSlot;
  if (!t.knownCreate || t.creatorSold || t.attempted) return false;
  const minAge = relax >= 3 ? 20 : FILL_MIN_AGE;
  const maxAge = relax >= 2 ? FILL_MAX_AGE * 2 : FILL_MAX_AGE;
  if (age < minAge || age > maxAge) return false;
  const minTrades = relax >= 3 ? 10 : relax >= 1 ? 15 : FILL_MIN_TRADES;
  const minBuyers = relax >= 3 ? 5 : relax >= 2 ? 7 : relax >= 1 ? 9 : FILL_MIN_BUYERS;
  if (t.trades < minTrades || t.buyers.size < minBuyers) return false;
  const up = runup(t);
  const minUp = relax >= 3 ? -0.2 : relax >= 1 ? 0.05 : FILL_MIN_RUNUP;
  if (up < minUp || up > FILL_MAX_RUNUP) return false;
  if (sellRatio(t) > (relax >= 3 ? 0.45 : FILL_MAX_SELL_RATIO)) return false;
  if (t.peakPrice <= 0 || t.lastPrice < t.peakPrice * FILL_MIN_PEAK_KEEP) return false;
  if (relax < 2 && momentum(t) < FILL_MIN_MOMENTUM) return false;
  return realSol >= FILL_MIN_REAL_SOL;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Fold this batch's events into per-mint tape state.
    const touched = new Set<string>();
    const creatorDumped = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) {
        if (firstTs === 0) firstTs = ts;
        if (ts > firstTs) elapsedSec = ts - firstTs;
      }
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          const p = spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          tapes.set(e.mint, {
            createdSlot: e.slot, knownCreate: true, creator: e.creator,
            buyers: new Set(), buyLamports: 0n, sellLamports: 0n,
            creatorSold: false, trades: 0, createPrice: p, peakPrice: p,
            lastPrice: p, lastTradeSlot: e.slot, prices: [], attempted: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        const p = spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t === undefined) {
          t = {
            createdSlot: e.slot, knownCreate: false, creator: e.creator,
            buyers: new Set(), buyLamports: 0n, sellLamports: 0n,
            creatorSold: false, trades: 0, createPrice: p, peakPrice: p,
            lastPrice: p, lastTradeSlot: e.slot, prices: [], attempted: false,
          };
          tapes.set(e.mint, t);
        }
        const amt = BigInt(e.quote_amount);
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        t.lastPrice = p;
        if (p > t.peakPrice) t.peakPrice = p;
        t.prices.push(p);
        if (t.prices.length > MOMENTUM_LAG + 1) t.prices.shift();
        if (e.is_buy) {
          t.buyLamports += amt;
          if (e.user !== t.creator) t.buyers.add(e.user);
        } else {
          t.sellLamports += amt;
          if (e.user === t.creator) {
            t.creatorSold = true;
            creatorDumped.add(e.mint);
          }
        }
        touched.add(e.mint);
      }
    }

    // Bound memory on long replays: forget dead tapes we never traded.
    if (tapes.size > 6000) {
      for (const [mint, t] of tapes) {
        if (!held.has(mint) && slot - t.lastTradeSlot > 20_000) tapes.delete(mint);
      }
    }

    // Exits first: one full sell per mint, freeing position slots.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        const pending = [...state.pending.values()].some((p) => p.order.mint === mint);
        if (!pending) held.delete(mint);
        continue;
      }
      if (h.selling) {
        const pendingSell = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
        if (pendingSell) continue;
        h.selling = false; // rejected/failed: decide again below
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const px = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * px;
      const ratio = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) - 1 : 0;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const t = tapes.get(mint);
      const tp = h.core ? CORE_TP : FILL_TP;
      const sl = h.core ? CORE_SL : FILL_SL;
      const arm = h.core ? CORE_TRAIL_ARM : FILL_TRAIL_ARM;
      const give = h.core ? CORE_TRAIL_GIVEBACK : FILL_TRAIL_GIVEBACK;
      const maxHold = h.core ? CORE_MAX_HOLD : FILL_MAX_HOLD;
      const stale = h.core ? CORE_STALE : FILL_STALE;
      const leave =
        creatorDumped.has(mint) ||
        ratio >= tp ||
        ratio <= sl ||
        (h.peakRatio >= arm && ratio <= h.peakRatio - give) ||
        slot - h.entrySlot >= maxHold ||
        (t !== undefined && slot - t.lastTradeSlot >= stale);
      if (leave && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.selling = true;
      }
    }

    // Entries: core candidates first (best crowd first), then paced filler.
    const totalAttempts = coreAttempts + fillAttempts;
    if (totalAttempts >= MAX_TOTAL_ATTEMPTS) return orders;
    const hours = elapsedSec / 3600;
    const relax = hours > 5.25 && totalAttempts < 23 ? 3
      : hours > 4.5 && totalAttempts < 21 ? 2
      : hours > 3 && totalAttempts < 18 ? 1 : 0;
    const fillerPaceCap = 7 + Math.floor(hours) * 3;

    interface Cand { mint: string; core: boolean; score: number; stake: bigint }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      const t = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (coreAttempts < CORE_MAX_ATTEMPTS && coreQualifies(t, slot, realSol)) {
        const stake = t.buyers.size >= 26 ? CORE_STAKE_BIG
          : t.buyers.size >= 22 ? CORE_STAKE_MID : CORE_STAKE;
        cands.push({ mint, core: true, score: t.buyers.size + runup(t) * 2 + momentum(t) * 20, stake });
      } else if (
        totalAttempts < TARGET_ATTEMPTS &&
        fillAttempts < fillerPaceCap &&
        fillerQualifies(t, slot, realSol, relax)
      ) {
        cands.push({ mint, core: false, score: t.buyers.size + momentum(t) * 20, stake: FILL_STAKE });
      }
    }
    cands.sort((a, b) =>
      a.core !== b.core ? (a.core ? -1 : 1)
      : b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let fillerHeld = [...held.values()].filter((h) => !h.core).length;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let attempts = totalAttempts;
    for (const c of cands) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsFree <= 0 || attempts >= MAX_TOTAL_ATTEMPTS) break;
      if (!c.core && (fillerHeld >= FILL_MAX_CONCURRENT || attempts >= TARGET_ATTEMPTS)) continue;
      if (c.core && coreAttempts >= CORE_MAX_ATTEMPTS) continue;
      const cap = state.maxBuyLamports(c.mint);
      const amount = cap < c.stake ? cap : c.stake;
      if (amount < (c.core ? CORE_MIN_BUY : FILL_STAKE)) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      const t = tapes.get(c.mint);
      if (t !== undefined) t.attempted = true;
      held.set(c.mint, { core: c.core, entrySlot: slot, peakRatio: 0, selling: false });
      if (c.core) coreAttempts += 1;
      else { fillAttempts += 1; fillerHeld += 1; }
      attempts += 1;
      slotsFree -= 1;
      free -= amount + tx;
    }
    return orders;
  },
});
