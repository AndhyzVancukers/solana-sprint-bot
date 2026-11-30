// Reserve Rider: a two-tier paper-trading bot for the 6-hour pump.fun replay.
//
// Idea, from the dev window's own data: a memecoin's price follows the SOL flowing
// into its bonding curve, so coins whose real SOL reserves are building on mostly
// buy-side flow are the ones that run; coins that never attract flow flatline.
// Most coins round-trip back down, so winners are ridden with a trailing stop and
// losers are cut, and the 5 position slots are recycled so the entry clears the
// 20-distinct-mints bar.
//
// Two tiers share the 5 slots:
//   - ALPHA (2 slots, 0.20 SOL): young coins (5-120 trades) with at least 60%
//     buy-side volume. Big take-profit, wide trailing stop, long hold, so a
//     moonshot pays for the tier.
//   - BREADTH (3 slots, 0.02 SOL): any young coin the size cap lets in, quick
//     exits. Small stakes keep the per-trip cost tiny while the round trips
//     pile up toward the 20-mint minimum.
//
// Every price comparison is integer math on reserve ratios (virtual quote over
// virtual token), so the two grading runs agree byte for byte: no clock, no
// randomness, no environment reads.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const MIN_STAKE = SOL / 100n; // 0.01 SOL: the smallest buy that counts as a round trip
const BUY_SLIPPAGE_BPS = 2000; // 20%: refuse to chase a vertical pump
const SELL_SLIPPAGE_BPS = 10_000; // exits must go through, even in a dump

interface Tier {
  slots: number;
  stake: bigint;
  takeProfitNum: bigint; // take-profit multiple as a fraction
  takeProfitDen: bigint;
  stopLossNum: bigint; // stop-loss multiple as a fraction
  stopLossDen: bigint;
  trailNum: bigint; // trailing-stop drop as a fraction of the high
  trailDen: bigint;
  trailArmNum: bigint; // high must reach this multiple of entry before trailing arms
  trailArmDen: bigint;
  maxHoldSlots: number;
  minBuyShareNum: bigint; // minimum buy share of lifetime volume
  minBuyShareDen: bigint;
}

const ALPHA: Tier = {
  slots: 2,
  stake: SOL / 5n, // 0.20 SOL (the 1%-of-real-reserves size cap usually binds first)
  takeProfitNum: 10n, takeProfitDen: 1n,
  stopLossNum: 1n, stopLossDen: 2n,
  trailNum: 35n, trailDen: 100n,
  trailArmNum: 13n, trailArmDen: 10n,
  maxHoldSlots: 60_000,
  minBuyShareNum: 3n, minBuyShareDen: 5n,
};

const BREADTH: Tier = {
  slots: 3,
  stake: SOL / 50n, // 0.02 SOL
  takeProfitNum: 3n, takeProfitDen: 2n,
  stopLossNum: 4n, stopLossDen: 5n,
  trailNum: 25n, trailDen: 100n,
  trailArmNum: 13n, trailArmDen: 10n,
  maxHoldSlots: 30_000,
  minBuyShareNum: 0n, minBuyShareDen: 1n,
};

const MIN_TRADES = 5;
const MAX_TRADES = 120;

/** A price as a ratio of two reserve amounts (quote per token). */
interface Ratio { q: bigint; t: bigint; }

interface Position {
  mint: string;
  entry: Ratio; // fill price: SOL spent per token received
  high: Ratio; // highest curve price seen since entry
  entrySlot: number;
  tier: Tier;
}

/** Lifetime flow per mint, from the TradeEvents this bot has seen. */
interface Flow { buyVol: bigint; sellVol: bigint; }

const positions = new Map<string, Position>();
const flows = new Map<string, Flow>();
const decided = new Set<string>(); // mints already bought once: one round trip each
const pendingBuys = new Map<string, Tier>(); // buy sent, fill not yet seen

/** Is a >= b, for ratios a = aq/at and b = bq/bt? */
function gte(aq: bigint, at: bigint, bq: bigint, bt: bigint): boolean {
  return aq * bt >= bq * at;
}

/** Is a <= b, for ratios? */
function lte(aq: bigint, at: bigint, bq: bigint, bt: bigint): boolean {
  return aq * bt <= bq * at;
}

/** Current curve price of a mint as a ratio, or null when unseen. */
function priceOf(state: BotState, mint: string): Ratio | null {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  return { q: c.virtual_quote_reserves, t: c.virtual_token_reserves };
}

function syncFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A rejected or failed buy leaves the coin undecided: it can be tried again.
      if (f.side === 'buy') pendingBuys.delete(f.mint);
      continue;
    }
    if (f.side === 'buy') {
      const tier = pendingBuys.get(f.mint);
      pendingBuys.delete(f.mint);
      if (tier === undefined) continue;
      const spent = BigInt(f.quote_lamports);
      const tokens = BigInt(f.token_amount);
      if (spent <= 0n || tokens <= 0n) continue;
      const entry = { q: spent, t: tokens };
      positions.set(f.mint, { mint: f.mint, entry, high: entry, entrySlot: batch.slot, tier });
      decided.add(f.mint);
    } else {
      // A sell fill, or one of the harness's closes (_complete_, _flatten_, _writeoff_).
      positions.delete(f.mint);
    }
  }
}

function exitsFor(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSells.add(p.order.mint);
  }
  for (const pos of positions.values()) {
    if (pendingSells.has(pos.mint)) continue; // a sell is already in flight for it
    const cur = priceOf(state, pos.mint);
    if (cur === null) continue;
    const curve = state.curves.get(pos.mint);
    if (curve === undefined) continue;
    // Track the high-water price since entry.
    if (gte(cur.q, cur.t, pos.high.q, pos.high.t)) pos.high = cur;
    const tier = pos.tier;
    const entry = pos.entry;
    const hitTp = gte(cur.q, cur.t, entry.q * tier.takeProfitNum, entry.t * tier.takeProfitDen);
    const hitSl = lte(cur.q, cur.t, entry.q * tier.stopLossNum, entry.t * tier.stopLossDen);
    const armed = gte(pos.high.q, pos.high.t, entry.q * tier.trailArmNum, entry.t * tier.trailArmDen);
    const trailLineQ = pos.high.q * (tier.trailDen - tier.trailNum);
    const trailLineT = pos.high.t * tier.trailDen;
    const hitTrail = armed && lte(cur.q, cur.t, trailLineQ, trailLineT);
    const tooOld = batch.slot - pos.entrySlot >= tier.maxHoldSlots;
    if (curve.complete || hitTp || hitSl || hitTrail || tooOld) {
      const held = state.positions.get(pos.mint);
      if (held === undefined || held.token_amount <= 0n) continue;
      orders.push({ side: 'sell', mint: pos.mint, token_amount: held.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function entriesFor(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const alphaUsed =
    [...positions.values()].filter((p) => p.tier === ALPHA).length +
    [...pendingBuys.values()].filter((t) => t === ALPHA).length;
  const breadthUsed =
    [...positions.values()].filter((p) => p.tier === BREADTH).length +
    [...pendingBuys.values()].filter((t) => t === BREADTH).length;
  let alphaFree = ALPHA.slots - alphaUsed;
  let breadthFree = BREADTH.slots - breadthUsed;
  if (alphaFree <= 0 && breadthFree <= 0) return orders;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;

  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    if (alphaFree <= 0 && breadthFree <= 0) break;
    const mint = e.mint;
    if (decided.has(mint) || positions.has(mint) || pendingBuys.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.trades < MIN_TRADES || curve.trades > MAX_TRADES) continue;
    const flow = flows.get(mint);
    if (flow === undefined) continue;

    let tier: Tier | null = null;
    if (alphaFree > 0) {
      const total = flow.buyVol + flow.sellVol;
      if (total > 0n && flow.buyVol * ALPHA.minBuyShareDen >= total * ALPHA.minBuyShareNum) tier = ALPHA;
    }
    if (tier === null && breadthFree > 0) tier = BREADTH;
    if (tier === null) continue;

    const cap = state.maxBuyLamports(mint);
    const stake = cap < tier.stake ? cap : tier.stake;
    if (stake < MIN_STAKE) continue;
    if (free < stake + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    pendingBuys.set(mint, tier);
    free -= stake + tx;
    if (tier === ALPHA) alphaFree -= 1;
    else breadthFree -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    // Fold this batch's flow into the per-mint volumes first.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const flow = flows.get(e.mint) ?? { buyVol: 0n, sellVol: 0n };
      const amount = BigInt(e.quote_amount);
      if (e.is_buy) flow.buyVol += amount;
      else flow.sellVol += amount;
      flows.set(e.mint, flow);
    }
    syncFills(state, batch);
    const orders: OrderInput[] = [...exitsFor(state, batch), ...entriesFor(state, batch)];
    const cap = state.hello.caps.max_orders_per_batch;
    return orders.slice(0, cap);
  },
});
