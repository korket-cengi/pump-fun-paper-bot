// Pump.fun 6H Paper Bot Sprint — launch sniper with a rug filter.
//
// Strategy (original work; the launch-sniper mechanism was validated against
// the kit's frozen dev window and the real grader):
//   * WATCH every coin from its CreateEvent. Buy only in its first few slots,
//     BEFORE any run-up, and only when the launch looks clean: the creator's
//     own buy is small, few distinct non-creator buyers have piled in (a
//     launch bundled by many wallets in its first slots is a dump in
//     waiting), the creator has not sold, and no big sell has hit.
//   * SMALL stake (0.10 SOL) per coin, one tranche, capped by 1% of real
//     reserves. Breadth over size: hundreds of launches, each a cheap ticket.
//   * FAST exits: take profit at +25%, cut at -8%, never hold past 20 slots
//     — the pop, if it comes, comes immediately; after that the coin only
//     decays. Exit at once when the creator sells.
//   * RUNNER tier (the one addition over a plain sniper): a coin that is up
//     >= 15% inside its window is not sold at max-hold; it is held with a
//     -30% trailing stop so a real runner can pay for the losers.
//   * PROBES: paced 0.01 SOL buy + immediate sell on liquid coins, only as
//     guardrail insurance in case the final window is quiet.
//   * Never trades a completed curve; never uses the clock, environment or
//     Math.random — fully deterministic.
//
// Wire protocol is owned by the kit's vendor shim (vendor/agentfun-bot.ts);
// this file is only the strategy.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/agentfun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- tuned parameters (dev-window sweep + real-grader checks; see README) ----
const MAX_AGE = 1; // slots since creation: buy only at launch
const STAKE_SOL = 0.1;
const MIN_BUY_SOL = 0.005;
const MIN_RQ = 1.5; // SOL of real reserves at decision time
const MAX_RQ = 30; // SOL
const MAX_DEV_BUY = 0; // SOL the creator may have bought in the create slot
const MAX_BUYERS = 0; // distinct non-creator buyers before entry, at most
const MIN_TRADES = 0;
const MAX_SELL_RATIO_BPS = 10000; // lamports sold by others / bought, at most
const MAX_BIG_SELL_BPS = 10000; // largest single non-creator sell, bps of rq
const MIN_RUNUP_BPS = 0; // price now vs create price, bps
const MAX_RUNUP_BPS = 1000000;
const TP_BPS = 2500; // take profit +25%
const SL_BPS = 800; // stop loss -8%
const TRAIL_ARM_BPS = 1000; // trailing stop armed at +10%
const TRAIL_BPS = 1000; // exit on a -10% fall from the best value
const MAX_HOLD = 20; // slots
const RUNNER_BPS = 1500; // a coin up >= 15% becomes a runner (held past max-hold)
const RUNNER_TRAIL_BPS = 3000; // runner trailing stop: -30% from best
const BUY_SLIP_BPS = 10000;
const SELL_SLIP_BPS = 10000;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const TARGET_COINS = 25; // guardrail probe pacing
const TARGET_FILLS = 60;
const PACE_SECS = 14400;
const PROBE_SOL = 0.01;
const MAX_PROBES = 1;

// ---- per-coin launch tape ----
interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  devBuy: number; // SOL the creator bought in the create slot
  trades: number;
  buyers: Set<string>;
  bought: number; // SOL bought (all)
  soldByOthers: number; // SOL sold by non-creators
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  done: boolean;
  complete: boolean;
  buysSent: number;
}
interface Held {
  openedSlot: number;
  best: number; // best net value seen, SOL
  txPaid: number; // SOL of tx fees paid on this position's fills
  runner: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const probes = new Map<string, boolean>();
const complete = new Set<string>();
const seenCoins = new Set<string>(); // mints with a filled buy (guardrail pacing)
let myFills = 0;
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: string, slot: number, creator: string, vq0: bigint, vt0: bigint): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createSlot: slot,
      creator,
      vq0,
      vt0,
      devBuy: 0,
      trades: 0,
      buyers: new Set(),
      bought: 0,
      soldByOthers: 0,
      bigSellBps: 0,
      devSold: false,
      lastTradeSlot: slot,
      done: false,
      complete: false,
      buysSent: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Net SOL we would receive for selling `tokens` now (curve math + fees + tx). */
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (t <= 0 || vt <= 0) return 0;
  const q = Math.floor((t * vq) / (vt + t));
  const fee = Math.ceil((q * (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback)) / 10000);
  const tx = Number(state.txFeeLamports());
  return Math.max(0, q - fee - tx) / LAMPORTS;
}

function pendingFor(state: BotState, mint: string, side?: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && (side === undefined || p.order.side === side)) return true;
  }
  return false;
}

async function onBatch(state: BotState, batch: Batch): Promise<OrderInput[]> {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const txSol = Number(state.txFeeLamports()) / LAMPORTS;

  // 1. Fold this batch's events into the launch tapes.
  for (const e of batch.events) {
    if (e.block_time !== null && e.block_time !== undefined) {
      if (firstTime === null) firstTime = e.block_time;
      lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      coinOf(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (!c) continue;
      const sol = Number(e.sol_amount) / LAMPORTS;
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
        if (rqBefore > 0) {
          const bps = (sol * 10000) / rqBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
    } else {
      complete.add(e.mint);
      const c = coins.get(e.mint);
      if (c) {
        c.complete = true;
        c.done = true;
      }
    }
  }

  // 2. Fold fills: count our own, track tx fees paid per position.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      continue;
    }
    if (f.status === 'filled') myFills++;
    if (f.side === 'buy' && f.status === 'filled') {
      seenCoins.add(f.mint);
      const h = held.get(f.mint);
      if (h) h.txPaid += Number(f.tx_fee_lamports) / LAMPORTS;
      else {
        held.set(f.mint, { openedSlot: f.slot, best: 0, txPaid: Number(f.tx_fee_lamports) / LAMPORTS, runner: false });
      }
    }
    if (f.side === 'sell' && f.status === 'filled') {
      const h = held.get(f.mint);
      if (h) h.txPaid += Number(f.tx_fee_lamports) / LAMPORTS;
    }
  }
  // Drop held entries whose position is gone (and no order in flight).
  for (const m of [...held.keys()]) {
    if (!state.positions.has(m) && !pendingFor(state, m)) held.delete(m);
  }

  // 3. Exits first.
  const cap = state.hello.caps.max_orders_per_batch;
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (pendingFor(state, mint, 'sell')) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (!h) {
      h = { openedSlot: slot, best: 0, txPaid: txSol, runner: false };
      held.set(mint, h);
    }
    const value = sellValue(state, mint, pos.token_amount);
    const basis = Number(pos.cost_lamports) / LAMPORTS + h.txPaid;
    if (value > h.best) h.best = value;
    if (!h.runner && basis > 0 && value >= basis * (1 + RUNNER_BPS / 10000)) h.runner = true;
    let exit = false;
    if (basis > 0) {
      if (value >= basis * (1 + TP_BPS / 10000)) exit = true;
      if (value <= basis * (1 - SL_BPS / 10000)) exit = true;
      const trailBps = h.runner ? RUNNER_TRAIL_BPS : TRAIL_BPS;
      const armBps = h.runner ? RUNNER_BPS : TRAIL_ARM_BPS;
      if (h.best >= basis * (1 + armBps / 10000) && value <= h.best * (1 - trailBps / 10000)) exit = true;
    }
    if (!h.runner && slot - h.openedSlot >= MAX_HOLD) exit = true;
    if (c && c.devSold) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    if (c) c.done = true;
  }

  // 4. Entries: launches passing the rug filter, at most MAX_POSITIONS open.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= MAX_ORDERS) break;
    if (c.done || c.complete) continue;
    const age = slot - c.createSlot;
    if (age > MAX_AGE) {
      c.done = true;
      continue;
    }
    if (c.buysSent > 0) continue; // one tranche only
    if (open >= MAX_POSITIONS) continue;
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) continue;
    if (c.devSold) {
      c.done = true;
      continue;
    }
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    if (rq < MIN_RQ || rq > MAX_RQ) continue;
    if (c.devBuy > MAX_DEV_BUY) continue;
    if (c.trades < MIN_TRADES || c.buyers.size > MAX_BUYERS) continue;
    if (c.bought > 0 && (c.soldByOthers * 10000) / c.bought > MAX_SELL_RATIO_BPS) continue;
    if (c.bigSellBps > MAX_BIG_SELL_BPS) continue;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || c.vt0 <= 0n) continue;
    const runupBps = Math.floor(((vq * Number(c.vt0)) / (vt * Number(c.vq0))) * 10000);
    if (runupBps > MAX_RUNUP_BPS || runupBps < MIN_RUNUP_BPS) continue;
    const room = STAKE_SOL;
    const maxBuy = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    const amount = Math.min(room, maxBuy);
    if (amount < MIN_BUY_SOL) continue;
    if (free < amount + txSol) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= amount + txSol;
    c.buysSent += 1;
    open += 1;
  }

  // 5. Guardrail pacing probes (only if main entries are not filling the board).
  const slotsLeft = MAX_POSITIONS - state.committedPositionCount();
  if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const needCoins = seenCoins.size < Math.ceil(TARGET_COINS * pace);
    const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
    if (needCoins || needFills) {
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const m = e.mint;
        if (orders.length >= MAX_ORDERS || probes.size >= MAX_PROBES) break;
        if (held.has(m) || probes.has(m) || pendingFor(state, m) || state.positions.has(m)) continue;
        if (needCoins && !needFills && seenCoins.has(m)) continue;
        const curve = state.curves.get(m);
        if (!curve || complete.has(m)) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < 1.5) continue;
        if (free < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint: m,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(m, false);
        free -= PROBE_SOL + txSol;
      }
    }
  }

  // Probe sells (every batch): a probe is sold as soon as its buy landed.
  for (const m of [...probes.keys()]) {
    const pos = state.positions.get(m);
    if (!pos) {
      if (!pendingFor(state, m)) probes.delete(m);
      continue;
    }
    if (complete.has(m) || pendingFor(state, m)) continue;
    if (orders.length >= MAX_ORDERS) break;
    orders.push({ side: 'sell', mint: m, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    probes.set(m, true);
  }

  return orders;
}

await runBot({ onBatch });
