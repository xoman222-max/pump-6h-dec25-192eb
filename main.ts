// Pump momentum rotation bot for the agent-fun/replay/v2 harness.
//
// Protocol shape: the harness sends one hello line (capital, caps, fees), then
// one batch per slot carrying that slot's events, marks and fills, and this
// bot answers each batch with a list of orders. Orders decided on the batch
// for a given slot fill a couple of slots later, so every decision here uses
// only information already present in the current or earlier batches.
//
// Strategy, in one paragraph: scan coins that traded in the current batch for
// confirmed short-horizon momentum (price rising over two lookbacks, buy
// volume dominating sell volume, enough trades to be a real crowd rather
// than one wallet), open a starter position sized by the per-batch reserve
// cap, then pyramid into winners in increasing clips while momentum holds so
// the right tail is carried at meaningful size. Exits are a hard stop, a
// trailing stop that tightens once a position has run, partial profit-taking
// on very large gains, a time stop for positions that go nowhere, and a
// portfolio drawdown brake that halts new buys well before the guardrail
// drawdown limit. At most five positions are held, so capital rotates into
// the strongest current flow instead of sitting in dead coins.
//
// Determinism: no clock, no randomness, no network, no environment reads.
// Candidate ties break on mint address, so two runs emit identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunable strategy constants (lamports are converted where needed) ----
const CFG = {
  minRealSol: 2.5, // ignore dust curves: order cap would be tiny anyway
  maxRealSol: 72, // near completion the remaining upside is capped
  minTrades: 12,
  momLongSlots: 160,
  momLongMin: 0.16, // +16% over the long lookback
  momShortSlots: 45,
  momShortMin: 0.05, // +5% over the short lookback
  momSpikeSlots: 14,
  momSpikeMax: 1.15, // refuse to chase a vertical last-seconds spike
  flowSlots: 160,
  buyShareMin: 0.60,
  flowTradesMin: 8,
  peakDrawdownMax: 0.28, // not already collapsing from its recent peak
  starterSol: 0.34,
  addClipSol: 0.5,
  addGapSlots: 10,
  addRiseMin: 1.09, // pyramid only after price rises past the last clip
  addGainMin: 1.12, // and only while comfortably above average cost
  maxMintCostSol: 2.4,
  maxExposureSol: 8.2,
  cashReserveSol: 0.4,
  stopLoss: 0.82, // sell at -18% versus average cost
  trailArmGain: 1.4, // trailing stop arms after +40%
  trailKeep: 0.78, // then exit 22% below the peak price
  hardTrailKeep: 0.68, // unconditional exit 32% below peak
  takeProfit1: 2.6, // sell half at +160%
  takeProfit2: 4.5, // sell half of the rest at +350%
  timeStopSlots: 2600,
  timeStopGainMax: 1.1,
  maxHoldSlots: 9000,
  staleSlots: 500, // no trades at all: the crowd left
  cooldownSlots: 350,
  maxEntriesPerMint: 3,
  haltEquitySol: 8.55, // hard portfolio stop: 14.5% below starting capital
  deriskDrawdown: 0.08, // halve clip sizes past 8% peak-to-current drawdown
  buySlippageBps: 2500,
  sellSlippageBps: 6000,
};

interface Point {
  slot: number;
  price: number;
  buy: number; // SOL of buy flow in this batch for the mint
  sell: number;
  trades: number;
}

interface Coin {
  mint: string;
  hist: Point[];
  peakPrice: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  // position bookkeeping (reset when flat)
  entrySlot: number;
  peakSinceEntry: number;
  lastAddSlot: number;
  lastAddPrice: number;
  tookProfit1: boolean;
  tookProfit2: boolean;
}

const coins = new Map<string, Coin>();
let peakEquity = 0;
let halted = false;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      hist: [],
      peakPrice: 0,
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntil: -1,
      entrySlot: -1,
      peakSinceEntry: 0,
      lastAddSlot: -1,
      lastAddPrice: 0,
      tookProfit1: false,
      tookProfit2: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// Price at or before (slot - lookback); 0 when history does not reach back.
function priceAgo(c: Coin, slot: number, lookback: number): number {
  const target = slot - lookback;
  let found = 0;
  for (const p of c.hist) {
    if (p.slot <= target) found = p.price;
    else break;
  }
  return found;
}

function flowSince(c: Coin, slot: number, lookback: number): { buy: number; sell: number; trades: number } {
  let buy = 0;
  let sell = 0;
  let trades = 0;
  for (const p of c.hist) {
    if (p.slot < slot - lookback) continue;
    buy += p.buy;
    sell += p.sell;
    trades += p.trades;
  }
  return { buy, sell, trades };
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    eq += (Number(pos.token_amount) * priceOf(state, mint)) / SOL * 0.97;
  }
  return eq;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / SOL;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(p.order.quote_lamports) / SOL;
  }
  return total;
}

function pendingFor(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // Fold this batch's trades into per-coin history.
  const tradedNow = new Set<string>();
  const flowNow = new Map<string, { buy: number; sell: number; trades: number }>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    tradedNow.add(e.mint);
    const f = flowNow.get(e.mint) ?? { buy: 0, sell: 0, trades: 0 };
    const solAmt = Number(BigInt(e.quote_amount)) / SOL;
    if (e.is_buy) f.buy += solAmt;
    else f.sell += solAmt;
    f.trades += 1;
    flowNow.set(e.mint, f);
  }
  for (const mint of tradedNow) {
    const c = coinFor(mint);
    const price = priceOf(state, mint);
    const f = flowNow.get(mint)!;
    c.hist.push({ slot, price, buy: f.buy, sell: f.sell, trades: f.trades });
    if (price > c.peakPrice) c.peakPrice = price;
    c.lastTradeSlot = slot;
    // Keep roughly the last 4000 slots of history; older points only matter
    // as lookback anchors, and the long lookback is far shorter than that.
    while (c.hist.length > 2 && c.hist[0].slot < slot - 4000) c.hist.shift();
  }

  const equity = equitySol(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (!halted && equity <= CFG.haltEquitySol && state.positions.size > 0) halted = true;
  const sizeScale = drawdown > CFG.deriskDrawdown ? 0.5 : 1;

  // ---- exits and pyramiding for held positions ----
  for (const [mint, pos] of [...state.positions].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const c = coinFor(mint);
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    if (c.entrySlot < 0) {
      c.entrySlot = slot;
      c.peakSinceEntry = price;
      c.lastAddPrice = price;
      c.lastAddSlot = slot;
    }
    if (price > c.peakSinceEntry) c.peakSinceEntry = price;
    const costSol = Number(pos.cost_lamports) / SOL;
    const valueSol = (Number(pos.token_amount) * price) / SOL;
    const gain = costSol > 0 ? valueSol / costSol : 1;
    const peakGain = c.peakSinceEntry > 0 && gain > 0 ? gain * (c.peakSinceEntry / price) : gain;
    const heldSlots = slot - c.entrySlot;
    const curve = state.curves.get(mint);
    const complete = curve?.complete ?? false;

    let sellFrac = 0;
    if (halted || complete) sellFrac = 1;
    else if (gain <= CFG.stopLoss) sellFrac = 1;
    else if (price <= c.peakSinceEntry * CFG.hardTrailKeep) sellFrac = 1;
    else if (peakGain >= CFG.trailArmGain && price <= c.peakSinceEntry * CFG.trailKeep) sellFrac = 1;
    else if (realSol(state, mint) < 0.8) sellFrac = 1;
    else if (slot - c.lastTradeSlot > CFG.staleSlots && gain < 1.25) sellFrac = 1;
    else if (heldSlots > CFG.maxHoldSlots) sellFrac = 1;
    else if (heldSlots > CFG.timeStopSlots && gain < CFG.timeStopGainMax) sellFrac = 1;
    else if (!c.tookProfit1 && gain >= CFG.takeProfit1) {
      sellFrac = 0.5;
      c.tookProfit1 = true;
    } else if (!c.tookProfit2 && gain >= CFG.takeProfit2) {
      sellFrac = 0.5;
      c.tookProfit2 = true;
    }

    if (sellFrac > 0 && !pendingFor(state, mint, 'sell')) {
      const tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
      if (tokens > 0n) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: CFG.sellSlippageBps });
        if (sellFrac >= 1) {
          c.cooldownUntil = slot + CFG.cooldownSlots;
          c.entrySlot = -1;
          c.peakSinceEntry = 0;
          c.tookProfit1 = false;
          c.tookProfit2 = false;
        }
      }
      continue;
    }

    // Pyramid: add a clip into strength, never into weakness.
    if (
      !halted &&
      orders.length < state.hello.caps.max_orders_per_batch &&
      !pendingFor(state, mint, 'buy') &&
      slot - c.lastAddSlot >= CFG.addGapSlots &&
      gain >= CFG.addGainMin &&
      price >= c.lastAddPrice * CFG.addRiseMin &&
      costSol < CFG.maxMintCostSol &&
      exposureSol(state) < CFG.maxExposureSol
    ) {
      const flow = flowSince(c, slot, CFG.flowSlots);
      const share = flow.buy + flow.sell > 0 ? flow.buy / (flow.buy + flow.sell) : 0;
      if (share >= 0.55) {
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const clip = Math.min(capSol * 0.95, CFG.addClipSol * sizeScale, CFG.maxMintCostSol - costSol);
        const freeSol = Number(state.freeCashLamports()) / SOL - CFG.cashReserveSol;
        const size = Math.min(clip, freeSol);
        if (size >= 0.03) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: CFG.buySlippageBps,
          });
          c.lastAddSlot = slot;
          c.lastAddPrice = price;
        }
      }
    }
  }

  // ---- new entries from coins that traded in this batch ----
  if (!halted && state.committedPositionCount() < state.hello.caps.max_open_positions) {
    interface Cand {
      mint: string;
      score: number;
      price: number;
    }
    const cands: Cand[] = [];
    for (const mint of tradedNow) {
      if (state.positions.has(mint) || pendingFor(state, mint, 'buy')) continue;
      const c = coinFor(mint);
      if (slot < c.cooldownUntil || c.entries >= CFG.maxEntriesPerMint) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.trades < CFG.minTrades) continue;
      const real = realSol(state, mint);
      if (real < CFG.minRealSol || real > CFG.maxRealSol) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const longAgo = priceAgo(c, slot, CFG.momLongSlots);
      const shortAgo = priceAgo(c, slot, CFG.momShortSlots);
      const spikeAgo = priceAgo(c, slot, CFG.momSpikeSlots);
      if (longAgo <= 0 || shortAgo <= 0) continue;
      const momLong = price / longAgo - 1;
      const momShort = price / shortAgo - 1;
      if (momLong < CFG.momLongMin || momShort < CFG.momShortMin) continue;
      if (spikeAgo > 0 && price / spikeAgo - 1 > CFG.momSpikeMax) continue;
      if (c.peakPrice > 0 && price < c.peakPrice * (1 - CFG.peakDrawdownMax)) continue;
      const flow = flowSince(c, slot, CFG.flowSlots);
      if (flow.trades < CFG.flowTradesMin) continue;
      const share = flow.buy + flow.sell > 0 ? flow.buy / (flow.buy + flow.sell) : 0;
      if (share < CFG.buyShareMin) continue;
      const score = momLong + 0.7 * momShort + 0.8 * (share - 0.5) + Math.min(flow.buy, 4) * 0.03;
      cands.push({ mint, score, price });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const cand of cands) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (exposureSol(state) >= CFG.maxExposureSol) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const freeSol = Number(state.freeCashLamports()) / SOL - CFG.cashReserveSol;
      const size = Math.min(capSol * 0.95, CFG.starterSol * sizeScale, freeSol);
      if (size < 0.03) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: CFG.buySlippageBps,
      });
      const c = coinFor(cand.mint);
      c.entries += 1;
      c.entrySlot = slot;
      c.peakSinceEntry = cand.price;
      c.lastAddSlot = slot;
      c.lastAddPrice = cand.price;
      c.tookProfit1 = false;
      c.tookProfit2 = false;
      slotsFree -= 1;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
