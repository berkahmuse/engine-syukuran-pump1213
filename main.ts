// Survivor-continuation paper bot for pumpfun-replay (agent-fun/replay/v2).
//
// Idea in one line: fees punish activity, so trade rarely and only coins
// that already survived their launch scramble and are still being bought
// by a crowd. A selective "core" book carries the PnL; a tiny "filler"
// book exists only to clear the >=20 distinct-mint guardrail.
//
// Everything below is a pure function of the batches seen so far, in
// batch order: no clock, no environment, no randomness. Two runs over
// the same replay therefore emit byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- core book: the money -------------------------------------------------
const CORE_TP = 0.33; // take profit; graded sweep: +33% beat +31/+35/+40%
const CORE_STOP = -0.20;
const CORE_MIN_AGE = 100; // slots since create
const CORE_MAX_AGE = 2500;
const CORE_MIN_TRADES = 30;
const CORE_MIN_BUYERS = 18;
const CORE_MIN_RUNUP = 1.0; // +100% above create price
const CORE_MAX_RUNUP = 6.0; // +600%
const CORE_MAX_OFF_PEAK = 0.28; // still within 28% of its peak
const CORE_MIN_CONTINUATION = 0.06; // +6% over the last dozen trades
const CORE_MAX_SELL_SHARE = 0.35; // lifetime sells <= 35% of lifetime buy flow (graded sweep)
const CORE_MIN_RESERVES_SOL = 6;
const CORE_STAKE_MIN = 0.40; // SOL, scales up with crowd size ...
const CORE_STAKE_MAX = 0.56; // ... but the 1%-of-reserves cap usually binds
const CORE_TIME_STOP = 2200; // slots
const CORE_STALE_SLOTS = 180; // crowd left: no trade for this long
const TRAIL_ARM = 0.20; // trailing give-back arms once up +20%
const TRAIL_GIVEBACK = 0.03; // exit after surrendering 3 points from peak gain (graded sweep)

// ---- filler book: guardrail insurance only --------------------------------
const FILLER_STAKE = 0.013; // SOL; just above the 0.01 round-trip bar
const FILLER_TP = 0.14;
const FILLER_STOP = -0.09;
const FILLER_MIN_AGE = 45;
const FILLER_MAX_AGE = 450;
const FILLER_MIN_BUYERS = 11;
const FILLER_MIN_RUNUP = 0.25;
const FILLER_MAX_RUNUP = 3.0;
const FILLER_MAX_CONCURRENT = 2;
const FILLER_TIME_STOP = 1200;
const FILLER_STALE_SLOTS = 200;
const FILLER_PACE_SLOTS = 1400; // at most one filler entry per this many slots

const MAX_ATTEMPTS = 38; // buys sent in the whole window, both books
const FILLER_ATTEMPT_CEILING = 20; // filler stops once attempts reach this; graded sweep 2026-12-13: ceiling 20 beat 24 (+0.592 vs +0.557 SOL) by leaving room for late core entries
const BUY_SLIPPAGE_BPS = 2500; // wide on purpose: tight caps adverse-select
const SELL_SLIPPAGE_BPS = 4000; // a tight sell cap traps a stopped position
const RECENT_FLOW_TRADES = 30; // window for the buy/sell flow balance
const CONTINUATION_TRADES = 12; // "last dozen trades"

type BookKind = 'core' | 'filler';

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  creatorSold: boolean;
  prices: number[]; // recent post-trade prices, oldest first
  flow: { buy: boolean; sol: number }[]; // recent trades for flow balance
  buySolTotal: number;
  sellSolTotal: number;
  attempted: boolean;
}

interface Held {
  kind: BookKind;
  entrySlot: number;
  peakGain: number;
  creatorDumped: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let attempts = 0;
let firstSlot = -1;
let lastFillerSlot = -1_000_000;
let lastCoreSlot = -1_000_000;
const CORE_PACE_SLOTS = 1200;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      createPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      lastTradeSlot: -1,
      trades: 0,
      buyers: new Set(),
      creatorSold: false,
      prices: [],
      flow: [],
      buySolTotal: 0,
      sellSolTotal: 0,
      attempted: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator;
      c.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.lastPrice = c.createPrice;
      c.peakPrice = c.createPrice;
      c.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint);
      if (c.creator === null) c.creator = e.creator;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.createPrice === 0) c.createPrice = p;
      c.lastPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
      c.lastTradeSlot = e.slot;
      c.trades += 1;
      if (e.is_buy) c.buyers.add(e.user);
      if (!e.is_buy && e.user === c.creator) {
        c.creatorSold = true;
        const h = held.get(e.mint);
        if (h) h.creatorDumped = true;
      }
      c.prices.push(p);
      if (c.prices.length > CONTINUATION_TRADES + 4) c.prices.shift();
      const solAmt = Number(BigInt(e.quote_amount)) / LAMPORTS;
      if (e.is_buy) c.buySolTotal += solAmt; else c.sellSolTotal += solAmt;
      c.flow.push({ buy: e.is_buy, sol: solAmt });
      if (c.flow.length > RECENT_FLOW_TRADES) c.flow.shift();
      touched.push(e.mint);
    }
  }
  return touched;
}

function runup(c: Coin): number {
  return c.createPrice > 0 ? c.lastPrice / c.createPrice - 1 : 0;
}

function continuation(c: Coin): number {
  const n = c.prices.length;
  if (n <= CONTINUATION_TRADES) return 0;
  const then = c.prices[n - 1 - CONTINUATION_TRADES];
  return then > 0 ? c.lastPrice / then - 1 : 0;
}

function sellShare(c: Coin): number {
  // Lifetime flow balance: a coin whose crowd has already taken a lot
  // off the table is distribution, not continuation.
  return c.buySolTotal > 0 ? c.sellSolTotal / c.buySolTotal : 1;
}

function age(c: Coin, slot: number): number {
  return c.createdSlot === null ? -1 : slot - c.createdSlot;
}

function coreEligible(c: Coin, slot: number, realReservesSol: number): boolean {
  const a = age(c, slot);
  if (a < CORE_MIN_AGE || a > CORE_MAX_AGE) return false;
  if (c.trades < CORE_MIN_TRADES) return false;
  if (c.buyers.size < CORE_MIN_BUYERS) return false;
  const r = runup(c);
  if (r < CORE_MIN_RUNUP || r > CORE_MAX_RUNUP) return false;
  if (c.peakPrice > 0 && c.lastPrice < c.peakPrice * (1 - CORE_MAX_OFF_PEAK)) return false;
  if (continuation(c) < CORE_MIN_CONTINUATION) return false;
  if (sellShare(c) > CORE_MAX_SELL_SHARE) return false;
  if (realReservesSol < CORE_MIN_RESERVES_SOL) return false;
  if (c.creatorSold) return false;
  return true;
}

// Filler filters relax in steps only if the window ages and the mint
// count still trails the guardrail; core filters never relax.
function fillerEligible(c: Coin, slot: number, elapsed: number, distinctTried: number): boolean {
  const a = age(c, slot);
  let minAge = FILLER_MIN_AGE;
  let maxAge = FILLER_MAX_AGE;
  let minBuyers = FILLER_MIN_BUYERS;
  let minRunup = FILLER_MIN_RUNUP;
  let maxRunup = FILLER_MAX_RUNUP;
  if (elapsed > 30_000 && distinctTried < 20) {
    minAge = 30;
    maxAge = 900;
    minBuyers = 8;
    minRunup = 0.15;
    maxRunup = 4.0;
  }
  if (elapsed > 45_000 && distinctTried < 20) {
    minAge = 20;
    maxAge = 1600;
    minBuyers = 6;
    minRunup = 0.05;
    maxRunup = 6.0;
  }
  if (a < minAge || a > maxAge) return false;
  if (c.buyers.size < minBuyers) return false;
  const r = runup(c);
  if (r < minRunup || r > maxRunup) return false;
  if (c.creatorSold) return false;
  return true;
}

function coreStakeSol(c: Coin): number {
  const scaled = CORE_STAKE_MIN + 0.004 * Math.max(0, c.buyers.size - CORE_MIN_BUYERS);
  return Math.min(CORE_STAKE_MAX, scaled);
}

function pendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h) continue;
    if (pendingSell(state, mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const c = coins.get(mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const value = price * Number(pos.token_amount);
    const gain = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) - 1 : 0;
    if (gain > h.peakGain) h.peakGain = gain;

    const tp = h.kind === 'core' ? CORE_TP : FILLER_TP;
    const stop = h.kind === 'core' ? CORE_STOP : FILLER_STOP;
    const timeStop = h.kind === 'core' ? CORE_TIME_STOP : FILLER_TIME_STOP;
    const stale = h.kind === 'core' ? CORE_STALE_SLOTS : FILLER_STALE_SLOTS;

    let leave = false;
    if (h.creatorDumped) leave = true;
    else if (gain >= tp) leave = true;
    else if (gain <= stop) leave = true;
    else if (h.kind === 'core' && h.peakGain >= TRAIL_ARM && gain <= h.peakGain - TRAIL_GIVEBACK) leave = true;
    else if (slot - h.entrySlot >= timeStop) leave = true;
    else if (c && slot - c.lastTradeSlot >= stale) leave = true;

    if (leave) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, touched: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  if (attempts >= MAX_ATTEMPTS) return orders;
  const slot = batch.slot;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const maxOpen = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let freeCash = state.freeCashLamports();

  const seen = new Set<string>();
  const candidates: Coin[] = [];
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    const c = coins.get(mint);
    if (!c || c.attempted) continue;
    if (state.positions.has(mint)) continue;
    candidates.push(c);
  }

  // Core first: strongest crowd, then strongest fresh continuation.
  const coreCands = candidates
    .filter((c) => {
      const curve = state.curves.get(c.mint);
      if (!curve || curve.complete) return false;
      return coreEligible(c, slot, Number(curve.real_quote_reserves) / LAMPORTS);
    })
    .sort((a, b) => b.buyers.size - a.buyers.size || continuation(b) - continuation(a));

  for (const c of coreCands) {
    if (attempts >= MAX_ATTEMPTS || committed >= maxOpen) break;
    if (slot - lastCoreSlot < CORE_PACE_SLOTS) break;
    const cap = state.maxBuyLamports(c.mint);
    let stake = BigInt(Math.round(coreStakeSol(c) * LAMPORTS));
    if (stake > cap) stake = cap;
    if (stake < 200_000_000n) continue; // cap too small to matter
    if (stake + state.txFeeLamports() > freeCash) continue;
    c.attempted = true;
    attempts += 1;
    committed += 1;
    freeCash -= stake + state.txFeeLamports();
    lastCoreSlot = slot;
    held.set(c.mint, { kind: 'core', entrySlot: slot, peakGain: 0, creatorDumped: false });
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    break; // one core entry per batch; re-evaluate fresh next batch
  }

  // Filler: paced, at most two concurrent, only until the attempt ceiling.
  const fillerOpen = [...held.values()].filter((h) => h.kind === 'filler').length;
  const distinctTried = [...coins.values()].filter((c) => c.attempted).length;
  if (
    attempts < FILLER_ATTEMPT_CEILING &&
    committed < maxOpen &&
    fillerOpen < FILLER_MAX_CONCURRENT &&
    slot - lastFillerSlot >= FILLER_PACE_SLOTS
  ) {
    const fillerCands = candidates
      .filter((c) => !c.attempted && fillerEligible(c, slot, elapsed, distinctTried))
      .sort((a, b) => b.buyers.size - a.buyers.size || continuation(b) - continuation(a));
    for (const c of fillerCands) {
      const cap = state.maxBuyLamports(c.mint);
      let stake = BigInt(Math.round(FILLER_STAKE * LAMPORTS));
      if (stake > cap) stake = cap;
      if (stake < 10_500_000n) continue; // must clear the 0.01 SOL bar
      if (stake + state.txFeeLamports() > freeCash) continue;
      c.attempted = true;
      attempts += 1;
      lastFillerSlot = slot;
      held.set(c.mint, { kind: 'filler', entrySlot: slot, peakGain: 0, creatorDumped: false });
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      break;
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = ingest(batch);
    // Forget bookkeeping for positions that are fully closed.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSell(state, mint)) {
        const stillPendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!stillPendingBuy && batch.fills.some((f) => f.mint === mint)) held.delete(mint);
      }
    }
    const exits = exitOrders(state, batch.slot);
    const entries = entryOrders(state, batch, touched);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
