// Pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
//
// The harness sends a hello, then one batch per slot with that slot's chain
// events, marks and fills; the bot answers each batch with orders. Orders
// decided on slot s fill at s + latency_slots, so every decision here is
// made on data that is already a couple of slots old.
//
// Strategy, in one paragraph: only buy curves that are already established
// (real SOL reserve in a middle band, dozens of trades behind them) while
// recent order flow is clearly buy-dominated and the price has risen
// moderately over the recent window without going vertical. Size each buy
// conservatively against the per-order reserve cap, hold at most the
// harness position cap, and leave fast: take-profit, a trailing stop once
// a position has run, a hard stop-loss, and a time stop so capital is
// never parked in a dead curve. Deterministic: no clock, no randomness,
// no environment reads.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 3; // curve must already hold real SOL: established, not a fresh launch
const MAX_REAL_SOL = 65; // stay clear of the completion zone where the curve migrates
const MIN_TRADES = 40; // enough history that flow statistics mean something
const FLOW_WINDOW_SLOTS = 1200; // recent-flow lookback
const MIN_BUY_COUNT = 5;
const MIN_UNIQUE_BUYERS = 3;
const MIN_NET_FLOW_SOL = 0.4; // buys minus sells, in SOL, over the window
const MIN_FLOW_RATIO = 1.6; // buy quote volume / sell quote volume
const MIN_MOMENTUM = 0.08; // price up at least 8% over the window
const MAX_MOMENTUM = 0.32; // ...but not more than +32%: chasing vertical candles was the
// single biggest loser on the dev window; moderate, steady rises continue better
const MAX_PULLBACK_FROM_PEAK = 0.12; // price still near its window peak

// ---- sizing --------------------------------------------------------------
const MAX_BUY_SOL = 0.5; // hard cap per position, out of 10 SOL starting cash
const CAP_FRACTION = 0.95; // stay just under the harness per-order reserve cap
const MIN_BUY_SOL = 0.03; // guardrail round trips need >= 0.01 SOL; keep margin
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 1.55; // sell everything at +55% estimated value over cost;
// cutting winners at +35% left too much on the table, the trailing stop guards the rest
const TRAIL_ARM = 1.22; // trailing stop arms once value reached +22%
const TRAIL_GIVEBACK = 0.82; // ...and fires after giving back to 82% of peak value
const STOP_LOSS = 0.65; // hard exit at -35% estimated value; a tighter stop shook
// the bot out of ordinary bonding-curve noise that later recovered
const MAX_HOLD_SLOTS = 6000; // time stop
const STALE_HOLD_SLOTS = 2500; // earlier time stop when the trade went nowhere
const STALE_VALUE = 1.05;
const REENTRY_COOLDOWN_SLOTS = 2500;
const MAX_ENTRIES_PER_MINT = 2;
const FEE_FRACTION = 0.0125; // protocol + creator fee estimate for valuing a sell

interface TradeTick {
  slot: number;
  isBuy: boolean;
  quoteSol: number;
  user: string;
  price: number; // virtual quote reserves / virtual token reserves
}

interface MintTrack {
  ticks: TradeTick[];
  lastSlot: number;
}

interface PositionTrack {
  entrySlot: number;
  peakValueRatio: number;
}

const tracks = new Map<string, MintTrack>();
const positions = new Map<string, PositionTrack>();
const cooldownUntil = new Map<string, number>();
const entriesPerMint = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Estimated SOL a full sell would return right now, constant-product style,
// net of the curve fee. This is only for exit decisions, never an order size.
function estimatedSellSol(state: BotState, mint: string, tokenAmount: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokenAmount === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokenAmount);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * t) / (vt + t) * (1 - FEE_FRACTION);
}

function recordBatch(batch: Batch): string[] {
  const traded: string[] = [];
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    let track = tracks.get(event.mint);
    if (!track) {
      track = { ticks: [], lastSlot: event.slot };
      tracks.set(event.mint, track);
    }
    track.ticks.push({
      slot: event.slot,
      isBuy: event.is_buy,
      quoteSol: Number(BigInt(event.quote_amount)) / SOL,
      user: event.user,
      price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
    });
    track.lastSlot = event.slot;
    if (!traded.includes(event.mint)) traded.push(event.mint);
    // Keep a little more than the flow window so momentum has a base price.
    const cutoff = event.slot - FLOW_WINDOW_SLOTS * 2;
    while (track.ticks.length > 0 && track.ticks[0].slot < cutoff) track.ticks.shift();
  }
  return traded;
}

interface FlowStats {
  buyCount: number;
  uniqueBuyers: number;
  buySol: number;
  sellSol: number;
  momentum: number;
  pullback: number;
}

function flowStats(track: MintTrack, nowSlot: number): FlowStats | null {
  const from = nowSlot - FLOW_WINDOW_SLOTS;
  let buyCount = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  let basePrice = 0;
  let peakPrice = 0;
  let lastPrice = 0;
  for (const tick of track.ticks) {
    if (tick.slot <= from) {
      basePrice = tick.price; // last price at or before the window start
      continue;
    }
    if (basePrice === 0) basePrice = tick.price;
    if (tick.price > peakPrice) peakPrice = tick.price;
    lastPrice = tick.price;
    if (tick.isBuy) {
      buyCount += 1;
      buySol += tick.quoteSol;
      buyers.add(tick.user);
    } else {
      sellSol += tick.quoteSol;
    }
  }
  if (basePrice <= 0 || lastPrice <= 0 || peakPrice <= 0) return null;
  return {
    buyCount,
    uniqueBuyers: buyers.size,
    buySol,
    sellSol,
    momentum: lastPrice / basePrice - 1,
    pullback: 1 - lastPrice / peakPrice,
  };
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const mints = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === side) mints.add(pending.order.mint);
  }
  return mints;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');
  for (const [mint, holding] of state.positions) {
    let track = positions.get(mint);
    if (!track) {
      track = { entrySlot: batch.slot, peakValueRatio: 1 };
      positions.set(mint, track);
    }
    if (selling.has(mint)) continue;
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const valueRatio = estimatedSellSol(state, mint, holding.token_amount) / costSol;
    if (valueRatio > track.peakValueRatio) track.peakValueRatio = valueRatio;
    const heldSlots = batch.slot - track.entrySlot;
    const curve = state.curves.get(mint);
    const shouldExit =
      (curve !== undefined && curve.complete) ||
      valueRatio >= TAKE_PROFIT ||
      valueRatio <= STOP_LOSS ||
      (track.peakValueRatio >= TRAIL_ARM && valueRatio <= track.peakValueRatio * TRAIL_GIVEBACK) ||
      heldSlots >= MAX_HOLD_SLOTS ||
      (heldSlots >= STALE_HOLD_SLOTS && valueRatio < STALE_VALUE);
    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      cooldownUntil.set(mint, batch.slot + REENTRY_COOLDOWN_SLOTS);
      positions.delete(mint);
    }
  }
  // Forget position tracks for mints the account no longer holds (filled
  // sells, harness closes on completion, end-of-data flattening).
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint)) positions.delete(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
}

function entryCandidates(state: BotState, batch: Batch, traded: string[]): Candidate[] {
  const buying = pendingMints(state, 'buy');
  const candidates: Candidate[] = [];
  for (const mint of traded) {
    if (state.positions.has(mint) || buying.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
    if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
    const curve = state.curves.get(mint);
    const track = tracks.get(mint);
    if (!curve || !track || curve.complete) continue;
    if (curve.trades < MIN_TRADES) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    const stats = flowStats(track, batch.slot);
    if (!stats) continue;
    if (stats.buyCount < MIN_BUY_COUNT) continue;
    if (stats.uniqueBuyers < MIN_UNIQUE_BUYERS) continue;
    const netFlow = stats.buySol - stats.sellSol;
    if (netFlow < MIN_NET_FLOW_SOL) continue;
    if (stats.buySol < stats.sellSol * MIN_FLOW_RATIO) continue;
    if (stats.momentum < MIN_MOMENTUM || stats.momentum > MAX_MOMENTUM) continue;
    if (stats.pullback > MAX_PULLBACK_FROM_PEAK) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const sizeSol = Math.min(MAX_BUY_SOL, capSol * CAP_FRACTION);
    if (sizeSol < MIN_BUY_SOL) continue;
    // Prefer strong net flow relative to curve size, broad buyer base,
    // and momentum in the middle of the allowed band.
    const score =
      netFlow / Math.max(realSol, 1) +
      stats.uniqueBuyers * 0.01 +
      Math.min(stats.momentum, 0.5) * 0.5;
    candidates.push({ mint, score, sizeSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return candidates;
}

function pruneTracks(nowSlot: number): void {
  if (tracks.size < 4000) return;
  for (const [mint, track] of tracks) {
    if (nowSlot - track.lastSlot > FLOW_WINDOW_SLOTS * 4 && !positions.has(mint)) {
      tracks.delete(mint);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const traded = recordBatch(batch);
    const orders = exitOrders(state, batch);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0 && orders.length < maxOrders) {
      let freeCashSol = Number(state.freeCashLamports()) / SOL;
      let taken = 0;
      for (const candidate of entryCandidates(state, batch, traded)) {
        if (taken >= openSlots || orders.length >= maxOrders) break;
        if (candidate.sizeSol > freeCashSol - 0.01) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(candidate.sizeSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        entriesPerMint.set(candidate.mint, (entriesPerMint.get(candidate.mint) ?? 0) + 1);
        freeCashSol -= candidate.sizeSol;
        taken += 1;
      }
    }
    pruneTracks(batch.slot);
    return orders;
  },
});
