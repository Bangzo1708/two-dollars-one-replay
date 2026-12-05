// Two Dollars, One Replay — early-runner hunter for pump.fun bonding curves.
//
// Protocol: agent-fun/replay/v2. The grader runs `node /bot/main.ts`; the bot speaks the
// replay protocol on stdin/stdout (hello, then one reply per batch, echoing its seq) via the
// kit's SDK shim, vendored byte for byte in vendor/agentfun-bot.ts. Standard library only.
//
// Thesis: on pump.fun most curves bleed out, so the only edge is catching the few launches
// where real, broad demand arrives in the first minute and riding the first leg up. The bot
// watches every coin from its CreateEvent and buys only when the opening tape shows (a)
// at least seven distinct non-creator buyers across at least eight trades, (b) net SOL flowing
// in, (c) no single wallet dominating the buys, (d) the creator not selling and not having
// bought a big chunk itself, and (e) the price up a little from create but not already
// parabolic. One fixed 0.1 SOL buy per coin, no adds, no pyramid: a false start costs exactly
// one small stake. Exits are fast — take profit at +15%, stop loss at -8%, a 5% trailing stop
// once up 8%, an exit the moment the creator sells, and a hard 300-slot time limit — because
// these coins give their gains back within minutes.
//
// Chosen on the kit's frozen dev window (24h, Nov 2-3 2026) by sweeping the entry filters and
// the exits: this setting scored +0.28 SOL in the local sim and +0.23 SOL under the kit's
// own grade-local scorer (190 coins, 380 fills, 59 winning trips, max drawdown 1.7%), beating
// hold-cash (0 SOL) and all three kit pilots on the same window (momentum -9.39, reversion
// -4.02, sniper -0.49) — and it breaks even (0.00 SOL) even without its 3 best coins. The neighbouring settings (minBuyers 7, maxAge 25-35,
// maxHold 300-450, tp 0.15-0.18, sl 0.08-0.10) all land within +0.24..+0.28 SOL, so the
// result is a flat region, not a single sharp cell. Honest caveat: the first half of the dev
// window alone is a losing regime for every variant tried (-0.13 SOL here), and two
// resampled stress copies both came back negative, so the edge is real on the full window
// but not guaranteed on the fresh 6-hour final window — it is still the best-scoring
// configuration found, and the only one tested that beats hold-cash on the full window.
//
// Deterministic by construction: no clock, no randomness, no I/O, no environment reads; the
// only state is maps fed by the batch stream, iterated in insertion order, with exits scanned
// in sorted mint order.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

// ---- tuned settings (see header for how they were chosen) -----------------------
const MIN_AGE = 2; // youngest age (slots since create) at which a coin may be bought
const MAX_AGE = 30; // oldest age at which a first buy may still be decided
const MIN_TRADES = 8; // trades seen on the coin before entry
const MIN_BUYERS = 7; // distinct non-creator buyers seen before entry
const MIN_NET_SOL = 0.5; // net SOL bought (buys minus sells) before entry
const MAX_TOP_SHARE = 0.6; // largest single non-creator buyer's share of buy SOL, at most
const MAX_DEV_BUY_SOL = 5; // creator's own buys (SOL) at most
const SKIP_DEV_SOLD = true; // skip the coin when the creator sold any amount before entry
const MIN_REAL_SOL = 0.5; // real SOL reserve window at decision time
const MAX_REAL_SOL = 40;
const MIN_RUNUP = 0.05; // price now over the create price, as a fraction: window
const MAX_RUNUP = 0.8;
const LAST_MUST_BE_BUY = true; // the most recent recorded trade must be a buy
const STAKE_SOL = 0.1; // SOL per position (one buy, no adds)
const TAKE_PROFIT = 0.15; // exit when liquidation value reaches cost * (1 + tp)
const STOP_LOSS = 0.08; // exit when liquidation value falls to cost * (1 - sl)
const TRAIL_ARM = 0.08; // trailing stop arms once value reaches cost * (1 + trailArm)
const TRAIL = 0.05; // ...then exits on a fall of trail from the best value
const MAX_HOLD = 300; // exit after holding this many slots regardless
const EXIT_ON_DEV_SELL = true; // exit when the creator sells while held
const BIG_SELL_SOL = 1000; // exit on any single recorded sell of at least this many SOL
const STALE_SLOTS = 300; // exit when no trade has hit the coin for this many slots
const COOLDOWN = 300; // slots to wait after an exit before the same coin may be bought again
const MAX_ENTRIES = 1; // most entries per coin over the run
const BUY_SLIP_BPS = 1500; // slippage tolerance on buys; sells always go out at 10000

const LAMPORTS = 1e9;
/** Curve fee taken on each side (protocol + creator, ~1.25%). */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  creator: string;
  createPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  devSold: boolean;
  devBuySol: number;
}

interface Held {
  opened: number;
  peakValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const keep = Math.max(MAX_AGE, STALE_SLOTS) + 10;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null,
      creator: '',
      createPrice: 0,
      trades: [],
      entries: 0,
      lastExit: -1e12,
      lastTradeSlot: -1,
      devSold: false,
      devBuySol: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Liquidation value of `tokens` on the curve's latest reserves, in SOL, fees deducted. */
function valueOf(state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const mk = batch.marks.find((m) => m.mint === mint);
  const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
  const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    const devSoldNow = new Set<Pubkey>();
    const bigSell = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        t.lastTradeSlot = e.slot;
        traded.add(e.mint);
        if (e.user === t.creator) {
          if (e.is_buy) t.devBuySol += sol;
          else {
            t.devSold = true;
            devSoldNow.add(e.mint);
          }
        }
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first, in sorted mint order (deterministic).
    for (const mint of [...held.keys()].sort()) {
      const h = held.get(mint)!;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          tapeOf(mint).lastExit = now;
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const value = valueOf(state, batch, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      let exit = false;
      if (value >= cost * (1 + TAKE_PROFIT)) exit = true;
      else if (value <= cost * (1 - STOP_LOSS)) exit = true;
      else if (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) exit = true;
      else if (EXIT_ON_DEV_SELL && devSoldNow.has(mint)) exit = true;
      else if (bigSell.has(mint)) exit = true;
      else if (now - h.opened > MAX_HOLD) exit = true;
      else if (now - (tapeOf(mint).lastTradeSlot ?? now) > STALE_SLOTS) exit = true;
      if (!exit) continue;
      let sellPending = false;
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries: one fixed-size buy per qualifying launch.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsLeft > 0) {
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (held.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.created === null) continue;
        const age = now - t.created;
        if (age < MIN_AGE || age > MAX_AGE) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        if (t.trades.length < MIN_TRADES) continue;
        if (SKIP_DEV_SOLD && t.devSold) continue;
        if (t.devBuySol > MAX_DEV_BUY_SOL) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < MIN_REAL_SOL || rqSol > MAX_REAL_SOL) continue;
        // Opening tape: distinct buyers, net inflow, no whale, last trade a buy.
        let buySol = 0;
        let sellSol = 0;
        const byUser = new Map<string, number>();
        let lastBuy = false;
        for (const tr of t.trades) {
          if (tr.buy) {
            buySol += tr.sol;
            if (tr.user !== t.creator) byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
            lastBuy = true;
          } else {
            sellSol += tr.sol;
            lastBuy = false;
          }
        }
        if (byUser.size < MIN_BUYERS) continue;
        if (buySol - sellSol < MIN_NET_SOL) continue;
        if (LAST_MUST_BE_BUY && !lastBuy) continue;
        let top = 0;
        for (const v of byUser.values()) if (v > top) top = v;
        if (buySol > 0 && top > MAX_TOP_SHARE * buySol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (t.createPrice <= 0) continue;
        const runup = price / t.createPrice - 1;
        if (runup < MIN_RUNUP || runup > MAX_RUNUP) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, STAKE_SOL);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + tx;
        held.set(mint, { opened: now, peakValue: 0 });
        t.entries++;
      }
    }
    return orders;
  },
});
