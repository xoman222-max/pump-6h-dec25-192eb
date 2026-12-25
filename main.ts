// Early-crowd momentum bot for the agent-fun/replay/v2 harness.
//
// Protocol shape: the harness sends one hello line (capital, caps, fees), then
// one batch per slot carrying that slot's events, marks and fills, and this
// bot answers each batch with a list of orders. Orders decided on the batch
// for a given slot fill a couple of slots later, so every decision here uses
// only information already present in the current or earlier batches.
//
// What the dev window taught, and what this strategy does about it: most
// pump.fun coins decay from the moment they launch, and buying confirmed
// momentum late mostly buys the top. The one repeatable shape is a coin that
// attracts a real crowd in its first minutes: buy flow dominating sell flow,
// price already a multiple of launch, reserve growing. So the bot runs two
// small-ticket sleeves and lets pyramiding do the sizing:
//
//  - Snipe sleeve: coins under 700 slots old whose recent flow is at least
//    70% buys with at least 1 SOL of buy volume and a price 1.1x-8x launch.
//    Starter clips are tiny (the per-batch cap is 1% of real reserve, so
//    early clips are naturally small); winners get repeated add clips as
//    price rises, building a position only in coins that keep proving
//    themselves, up to a per-coin cost cap.
//  - Young sleeve: coins under 2500 slots old with overwhelming buy share
//    (>= 90%) and two-lookback momentum, for the runs the snipe sleeve
//    missed because the crowd arrived a little later.
//
// Exits are deliberately impatient: a hard stop, a trailing stop once a
// position has run, half off at +60%, a time stop for positions that go
// nowhere, and a stale-flow exit when the crowd leaves. Portfolio risk is
// capped three ways: per-coin and total exposure caps, clip sizes halved in
// a drawdown, and an equity brake - if equity falls 6% below starting
// capital or 5% below its peak after a real gain, main sizing halts and the
// bot only trades at 15% size until it has enough fills, locking in what it
// made instead of giving it back to a regime change. At most five positions
// are held, so capital rotates into the strongest current flow.
//
// Determinism: no clock, no randomness, no network, no environment reads.
// Candidate ties break on mint address, so two runs emit identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// Launch price in lamports per token unit: 30 SOL virtual reserve over
// 1.073e15 virtual token units on a fresh curve.
const LAUNCH_PRICE = 30_000_000_000 / 1_073_000_000_000_000;

const CFG = {
  // snipe sleeve
  snipeMaxAgeSlots: 700,
  snipeMinRealSol: 1,
  snipeBuyShareMin: 0.7,
  snipeBuyVolMinSol: 1,
  snipeMultMin: 1.1,
  snipeMultMax: 8,
  snipeStarterSol: 0.03,
  snipeStop: 0.8,
  snipeTrailKeep: 0.78,
  snipeTimeStopSlots: 900,
  // young sleeve
  youngMaxAgeSlots: 2500,
  youngMinRealSol: 4,
  youngBuyShareMin: 0.9,
  youngStarterSol: 0.1,
  momLongSlots: 160,
  momLongMin: 0.16,
  momShortSlots: 45,
  momShortMin: 0.05,
  // shared entry filters
  maxRealSol: 72,
  flowSlots: 160,
  spikeSlots: 14,
  spikeMax: 1.15,
  peakDrawdownMax: 0.6,
  cooldownSlots: 100,
  maxEntriesPerMint: 8,
  // sizing and pyramiding
  addClipSol: 0.08,
  addGapSlots: 6,
  addRiseMin: 1.03,
  addGainMin: 1.0,
  addBuyShareMin: 0.55,
  maxMintCostSol: 0.5,
  maxExposureSol: 6,
  cashReserveSol: 0.4,
  minOrderSol: 0.012,
  // exits
  stopLoss: 0.9,
  trailArmGain: 1.35,
  trailKeep: 0.88,
  hardTrailKeep: 0.82,
  takeProfitGain: 1.6,
  timeStopSlots: 700,
  timeStopGainMax: 1.06,
  maxHoldSlots: 3000,
  staleSlots: 300,
  // portfolio brake
  haltEquitySol: 9.4,
  equityTrailHalt: 0.05,
  haltScale: 0.15,
  targetFills: 200,
  deriskDrawdown: 0.06,
  buySlippageBps: 2500,
  sellSlippageBps: 6000,
};

interface Point {
  slot: number;
  price: number;
  buy: number;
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
  kind: 'snipe' | 'young' | '';
  entrySlot: number;
  peakSinceEntry: number;
  lastAddSlot: number;
  lastAddPrice: number;
  tookProfit: boolean;
}

const coins = new Map<string, Coin>();
let peakEquity = 0;
let halted = false;
let filledOrders = 0;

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
      kind: '',
      entrySlot: -1,
      peakSinceEntry: 0,
      lastAddSlot: -1,
      lastAddPrice: 0,
      tookProfit: false,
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

function priceAgo(c: Coin, slot: number, lookback: number): number {
  const target = slot - lookback;
  for (let i = c.hist.length - 1; i >= 0; i--) {
    if (c.hist[i].slot <= target) return c.hist[i].price;
  }
  return 0;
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
    eq += ((Number(pos.token_amount) * priceOf(state, mint)) / SOL) * 0.97;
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
  for (const f of batch.fills) if (f.status === 'filled') filledOrders += 1;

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
    while (c.hist.length > 2 && c.hist[0].slot < slot - 4000) c.hist.shift();
  }

  const equity = equitySol(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (
    !halted &&
    state.positions.size > 0 &&
    (equity <= CFG.haltEquitySol || (peakEquity > 10.3 && equity <= peakEquity * (1 - CFG.equityTrailHalt)))
  ) {
    halted = true;
  }
  // After the brake trips, only tiny clips until the fill count is healthy.
  const brakeScale = halted ? (filledOrders < CFG.targetFills ? CFG.haltScale : 0) : 1;
  const sizeScale = (drawdown > CFG.deriskDrawdown && equity < 10.5 ? 0.5 : 1) * brakeScale;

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
    const peakGain = gain * (c.peakSinceEntry / price);
    const heldSlots = slot - c.entrySlot;
    const complete = state.curves.get(mint)?.complete ?? false;
    const isSnipe = c.kind === 'snipe';

    let sellFrac = 0;
    if (complete) sellFrac = 1;
    else if (gain <= (isSnipe ? CFG.snipeStop : CFG.stopLoss)) sellFrac = 1;
    else if (!isSnipe && price <= c.peakSinceEntry * CFG.hardTrailKeep) sellFrac = 1;
    else if (peakGain >= CFG.trailArmGain && price <= c.peakSinceEntry * (isSnipe ? CFG.snipeTrailKeep : CFG.trailKeep))
      sellFrac = 1;
    else if (realSol(state, mint) < 0.8) sellFrac = 1;
    else if (slot - c.lastTradeSlot > CFG.staleSlots && gain < 1.25) sellFrac = 1;
    else if (heldSlots > CFG.maxHoldSlots) sellFrac = 1;
    else if (heldSlots > (isSnipe ? CFG.snipeTimeStopSlots : CFG.timeStopSlots) && gain < CFG.timeStopGainMax)
      sellFrac = 1;
    else if (!c.tookProfit && gain >= CFG.takeProfitGain) {
      sellFrac = 0.5;
      c.tookProfit = true;
    }

    if (sellFrac > 0) {
      if (!pendingFor(state, mint, 'sell')) {
        const tokens =
          sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: CFG.sellSlippageBps });
          if (sellFrac >= 1) {
            c.cooldownUntil = slot + CFG.cooldownSlots;
            c.entrySlot = -1;
            c.peakSinceEntry = 0;
            c.tookProfit = false;
          }
        }
      }
      continue;
    }

    // Pyramid: add a clip into strength, never into weakness. The clip is
    // capped by the harness reserve cap, so position size grows with the
    // coin's own liquidity rather than ahead of it.
    if (
      sizeScale > 0 &&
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
      if (share >= CFG.addBuyShareMin) {
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const freeSol = Number(state.freeCashLamports()) / SOL - CFG.cashReserveSol;
        const size = Math.min(capSol * 0.95, CFG.addClipSol * sizeScale, CFG.maxMintCostSol - costSol, freeSol);
        if (size >= CFG.minOrderSol) {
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
  if (sizeScale > 0 && state.committedPositionCount() < state.hello.caps.max_open_positions) {
    interface Cand {
      mint: string;
      score: number;
      price: number;
      starter: number;
      kind: 'snipe' | 'young';
    }
    const cands: Cand[] = [];
    for (const mint of tradedNow) {
      if (state.positions.has(mint) || pendingFor(state, mint, 'buy')) continue;
      const c = coinFor(mint);
      if (slot < c.cooldownUntil || c.entries >= CFG.maxEntriesPerMint) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const real = realSol(state, mint);
      if (real > CFG.maxRealSol) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const age = curve.created_slot === null ? 0 : slot - curve.created_slot;
      const spikeAgo = priceAgo(c, slot, CFG.spikeSlots);
      if (spikeAgo > 0 && price / spikeAgo - 1 > CFG.spikeMax) continue;
      if (c.peakPrice > 0 && price < c.peakPrice * (1 - CFG.peakDrawdownMax)) continue;
      const flow = flowSince(c, slot, CFG.flowSlots);
      const share = flow.buy + flow.sell > 0 ? flow.buy / (flow.buy + flow.sell) : 0;
      const mult = price / LAUNCH_PRICE;

      const snipe =
        c.entries === 0 &&
        age <= CFG.snipeMaxAgeSlots &&
        real >= CFG.snipeMinRealSol &&
        share >= CFG.snipeBuyShareMin &&
        flow.buy >= CFG.snipeBuyVolMinSol &&
        mult >= CFG.snipeMultMin &&
        mult <= CFG.snipeMultMax &&
        flow.trades >= 3;
      let young = false;
      if (!snipe && curve.trades >= 12 && flow.trades >= 8 && age <= CFG.youngMaxAgeSlots && real >= CFG.youngMinRealSol && share >= CFG.youngBuyShareMin) {
        const longAgo = priceAgo(c, slot, CFG.momLongSlots);
        const shortAgo = priceAgo(c, slot, CFG.momShortSlots);
        young =
          longAgo > 0 &&
          shortAgo > 0 &&
          price / longAgo - 1 >= CFG.momLongMin &&
          price / shortAgo - 1 >= CFG.momShortMin;
      }
      if (!snipe && !young) continue;
      const score = (snipe ? 3 : 0) + share + Math.min(flow.buy, 4) * 0.03;
      cands.push({
        mint,
        score,
        price,
        starter: snipe ? CFG.snipeStarterSol : CFG.youngStarterSol,
        kind: snipe ? 'snipe' : 'young',
      });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const cand of cands) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (exposureSol(state) >= CFG.maxExposureSol) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const freeSol = Number(state.freeCashLamports()) / SOL - CFG.cashReserveSol;
      const size = Math.min(capSol * 0.95, cand.starter * sizeScale, freeSol);
      if (size < CFG.minOrderSol) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: CFG.buySlippageBps,
      });
      const c = coinFor(cand.mint);
      c.entries += 1;
      c.kind = cand.kind;
      c.entrySlot = slot;
      c.peakSinceEntry = cand.price;
      c.lastAddSlot = slot;
      c.lastAddPrice = cand.price;
      c.tookProfit = false;
      slotsFree -= 1;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
