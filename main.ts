// Surge Pyramid: tape-anchored surge entry + reserve-scaled pyramid + pre-graduation harvest.
// Pump.fun 6H paper-trading bot for make.fun (pumpfun-replay/v2, agent-fun/replay/v2).
// Deterministic by construction: no clock, no randomness, no network, no environment reads.
// Seeded randomness is not needed: every decision is a pure function of the batches.
//
// Model (measured on the dev window): a curve's price is a deterministic function of its
// real SOL reserve, ratio ~ ((30+rq)/30)^2, graduation at rq=85.005 SOL = 14.7x the create
// price. Only 7 of 35 graduates are gradual enough to trade; the tradeable winners are
// slow organic climbers that peak 1,000-10,000 slots after create, so the bot enters on a
// tape surge (net inflow, distinct buyers, price near its window high, accelerating flow),
// pyramids the 1%-of-reserve cap every batch while reserves keep growing, and exits on a
// stop loss, a wide trailing stop, flow fade, or a pre-graduation harvest at rq>=70 SOL.
// Breadth is slot-capped (max 5 open positions) and every round trip is at least 0.01 SOL.
//
// Capital 10 SOL. Fees 95+30 bps per trade + 105,000 lamports per order. Latency 2 slots.
import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

/** Entry signal window, in slots. */
const WINDOW = 60;
/** Net buy SOL (buys minus sells) over the window. */
const MIN_NET_SOL = 2;
/** Buy trades in the window. */
const MIN_BUYS = 3;
/** Distinct buying wallets in the window. */
const MIN_BUYERS = 8;
/** Price now over price at the window start, minus 1: window. */
const MIN_PRICE_UP = 0.03;
const MAX_PRICE_UP = 2;
/** Newer-half net inflow must be at least this multiple of the older half's. */
const ACCEL = 0.5;
/** Price now at least this share of the window's high. */
const NEAR_HIGH = 0.93;
/** Curve real SOL bounds at entry. */
const MIN_RQ_SOL = 1;
const MAX_RQ_SOL = 10;
/** Slots since the CreateEvent before an entry is allowed. */
const MIN_AGE = 100;
/** SOL to put into one position in total. */
const STAKE_SOL = 3;
/** First buy of a position (SOL). */
const INITIAL_SOL = 0.1;
/** Each add-on buy (SOL); the 1% reserve cap binds first. */
const ADD_SOL = 1;
/** Add only once real SOL grew this multiple since the last add. */
const ADD_RQ_STEP = 1;
/** Add only while the position's close value is at least cost * (1 + ADD_IF_UP). */
const ADD_IF_UP = -0.05;
/** Add only while net SOL over the entry window is at least this. */
const ADD_NET_SOL = 0.2;
/** Smallest buy worth sending. */
const MIN_BUY_SOL = 0.01;
/** Slippage on buys (bps); sells always go out at 10000. */
const BUY_SLIP_BPS = 10000;
/** Exit when the position is worth this much under its cost. */
const STOP_LOSS = 0.1;
/** Trailing stop: exit on a fall of this share from the best value. */
const TRAIL = 0.35;
/** The trailing stop arms once value reached cost * (1 + TRAIL_ARM). */
const TRAIL_ARM = 0.2;
/** First take-profit: sell TP1_PART of the position once it is worth TP1 over its cost. */
const TP1 = 1.5;
const TP1_PART = 0.3;
/** Pre-graduation harvest: sell HARVEST_PART once real SOL passes this. */
const HARVEST_RQ = 70;
const HARVEST_PART = 0.5;
/** Exit everything once real SOL passes this (graduation is near). */
const FULL_EXIT_RQ = 82;
/** Exit when net SOL over FADE_WINDOW slots falls below -FADE_NET_SOL. */
const FADE_WINDOW = 20;
const FADE_NET_SOL = 2;
/** Exit after this many slots held (unless up HOLD_IF_UP). */
const MAX_HOLD = 1200;
const HOLD_IF_UP = 0.2;
/** Exit a position whose curve has seen no trade for this many slots (dead coin, free the slot). */
const STALE_SLOTS = 2000;
/** Exit a position whose close value fell under this (dust: not worth its own tx fee). */
const DUST_SOL = 0.002;
/** Slots to wait after an exit before the same curve may be bought again. */
const COOLDOWN = 100;
/** Most entries per curve over the run. */
const MAX_ENTRIES = 2;
/** Most surge positions open at once. */
const MAX_MAIN = 5;
/** Most SOL at cost across all positions at once (a drawdown guard). */
const MAX_EXPOSURE_SOL = 9;
/** Pause new entries while equity is this far under its peak. */
const DD_HALT = 0.2;
/** Never buy a coin whose creator has sold; cap the creator's own opening buy. */
const SKIP_DEV_SOLD = true;
const MAX_DEV_BUY = 5;
/** Lamports sold by others / lamports bought, at most. */
const MAX_SELL_RATIO = 1;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devBuy: number;
  devSold: boolean;
  bought: number;
  soldByOthers: number;
  lastTradeSlot: number;
  done: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastAddRq: number;
  lastValue: number;
  tookTp1: boolean;
  harvested: boolean;
  devSoldAtOpen: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
let peakEquity = 10;
const KEEP = Math.max(WINDOW, FADE_WINDOW) + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, creator: '', trades: [], entries: 0, lastExit: -1e12, devBuy: 0, devSold: false, bought: 0, soldByOthers: 0, lastTradeSlot: -1e12, done: false };
    tapes.set(mint, t);
  }
  return t;
}

/** Entry signal on a curve's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null) return false;
  const age = now - t.created;
  if (age < MIN_AGE) return false;
  if (SKIP_DEV_SOLD && t.devSold) return false;
  if (t.devBuy > MAX_DEV_BUY) return false;
  if (t.bought > 0 && t.soldByOthers > MAX_SELL_RATIO * t.bought) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  const net = buySol - sellSol;
  if (net < MIN_NET_SOL) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (netNew <= 0) return false;
  if (netOld > 0 && netNew < ACCEL * netOld) return false;
  return true;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const traded = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeOf(e.mint);
      t.created = e.slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
      traded.add(e.mint);
      t.lastTradeSlot = e.slot;
      if (e.is_buy) {
        t.bought += sol;
        if (e.user === t.creator && e.slot === t.created) t.devBuy += sol;
      } else if (e.user === t.creator) t.devSold = true;
      else t.soldByOthers += sol;
    } else if (e.event === 'CompleteEvent') {
      const t = tapes.get(e.mint);
      if (t) t.done = true;
    }
  }
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }
  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingByMint = new Map<Pubkey, number>();
  for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;

  // Equity + DD guardrail: pause new entries while in a deep drawdown.
  let equity = Number(state.cash) / LAMPORTS;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const mk = marks.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokens = Number(pos.token_amount);
    if (vt + tokens > 0) equity += ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE);
  }
  if (equity > peakEquity) peakEquity = equity;
  const ddHalted = peakEquity > 0 && equity < peakEquity * (1 - DD_HALT);

  const curveOf = (mint: Pubkey) => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    const mk = marks.get(mint);
    return {
      vq: mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves),
      vt: mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves),
      rq: (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS,
      complete: curve.complete,
    };
  };

  // Exits first.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const cv = curveOf(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        const t = tapeOf(mint);
        if (h.filled) t.lastExit = now;
        t.entries--;
      }
      continue;
    }
    h.filled = true;
    if (cv === null || cv.complete) continue;
    const tokens = Number(pos.token_amount);
    const value = cv.vt + tokens > 0 ? ((tokens * cv.vq) / (cv.vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx : 0;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const t = tapeOf(mint);
    let exit = h.exiting;
    if (!h.tookTp1 && cost > 0 && value >= cost * (1 + TP1)) {
      const part = Math.floor(tokens * TP1_PART);
      if (part > 0 && part < tokens && orders.length < cap && !pendingByMint.has(mint)) {
        orders.push({ side: 'sell', mint, token_amount: BigInt(part), max_slippage_bps: 10000 });
        h.tookTp1 = true;
        h.peakValue = value;
        continue;
      }
    }
    if (!h.harvested && cv.rq >= HARVEST_RQ) {
      const part = Math.floor(tokens * HARVEST_PART);
      if (part > 0 && part < tokens && orders.length < cap && !pendingByMint.has(mint)) {
        orders.push({ side: 'sell', mint, token_amount: BigInt(part), max_slippage_bps: 10000 });
        h.harvested = true;
        continue;
      }
    }
    if (!exit && cost > 0 && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && flow(t, now, FADE_WINDOW) < -FADE_NET_SOL) exit = true;
    if (!exit && cv.rq >= FULL_EXIT_RQ) exit = true;
    if (!exit && t.devSold && !h.devSoldAtOpen) exit = true;
    if (!exit && now - h.opened > MAX_HOLD && value < cost * (1 + HOLD_IF_UP)) exit = true;
    if (!exit && now - t.lastTradeSlot > STALE_SLOTS) exit = true;
    if (!exit && value < DUST_SOL) exit = true;
    if (!exit) continue;
    h.exiting = true;
    if (pendingByMint.has(mint)) {
      let sellPending = false;
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      if (sellPending) continue;
    }
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
  }

  // Entries on traded mints with a surge signal.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  let mainLeft = MAX_MAIN - held.size;
  let exposure = 0;
  for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
  if (!ddHalted) {
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || held.has(mint)) continue;
      const t = tapes.get(mint)!;
      if (t.done) continue;
      if (slotsLeft <= 0 || mainLeft <= 0) break;
      if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(t, now, rqSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, INITIAL_SOL, STAKE_SOL, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += amount;
      held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastAddRq: rqSol, lastValue: 0, tookTp1: false, harvested: false, devSoldAtOpen: t.devSold });
      t.entries++;
      slotsLeft--;
      mainLeft--;
    }
  }

  // Pyramid adds: every batch, fastest risers first (deterministic order).
  const addCands: { mint: Pubkey; h: Held; growth: number }[] = [];
  for (const [mint, h] of held) {
    if (h.exiting || !h.filled) continue;
    const pos = state.positions.get(mint);
    const cv = curveOf(mint);
    if (pos === undefined || cv === null || cv.complete) continue;
    if (pendingByMint.has(mint)) continue;
    if (h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
    if (cv.rq < h.lastAddRq * ADD_RQ_STEP) continue;
    const price = cv.vq / cv.vt;
    if (price < h.lastAddPrice) continue;
    if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + ADD_IF_UP)) continue;
    if (flow(tapeOf(mint), now, WINDOW) < ADD_NET_SOL) continue;
    addCands.push({ mint, h, growth: cv.rq / h.lastAddRq });
  }
  addCands.sort((a, b) => (b.growth - a.growth) || (a.mint < b.mint ? -1 : 1));
  for (const { mint, h } of addCands) {
    if (orders.length >= cap) break;
    const cv = curveOf(mint)!;
    const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
    let amount = Math.min(capSol, ADD_SOL, STAKE_SOL - h.invested, MAX_EXPOSURE_SOL - exposure);
    if (amount > free - tx) amount = free - tx;
    if (amount < MIN_BUY_SOL) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
    free -= amount + tx;
    exposure += amount;
    h.invested += amount;
    h.lastAddPrice = cv.vq / cv.vt;
    h.lastAddRq = cv.rq;
  }
  return orders;
}

await runBot({ onBatch });
