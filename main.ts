// Pump.fun 6H free paper-replay sniper. Paper only — the replay harness is
// the only counterparty; nothing here can touch a real wallet.
//
// Same family as my other sprint bots, tuned slightly tighter: 0.08 SOL
// stake, real reserve 3–25 SOL, peel half at +15%, rest at +30%, cut at
// -7.5%, bail the moment the creator sells, ~28-slot maximum hold. Entry is
// decided one slot after creation and demands exactly one outside buyer and
// a modest, non-selling creator.

import { BPS, runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const CFG = {
  stake: 80_000_000n, // 0.08 SOL
  minReserve: 3_000_000_000n,
  maxReserve: 25_000_000_000n,
  maxCreatorBuy: 1_500_000_000n,
  peel1Bps: 1500n,
  peel2Bps: 3000n,
  cutBps: -750n,
  maxHoldSlots: 28,
  feeHaircutBps: 125n,
};

interface Launch {
  creator: string;
  createdSlot: number;
  outsideBuyers: Set<string>;
  creatorBuy: bigint;
  creatorSold: boolean;
  decided: boolean;
}

interface Held {
  entrySlot: number;
  peeled: boolean;
  bail: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

function exitValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0n;
  const gross =
    (tokens * curve.virtual_quote_reserves) /
    (curve.virtual_token_reserves + tokens);
  return (gross * (BPS - CFG.feeHaircutBps)) / BPS;
}

function sellInFlight(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === "sell") return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      launches.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        outsideBuyers: new Set(),
        creatorBuy: 0n,
        creatorSold: false,
        decided: false,
      });
    } else if (e.event === "TradeEvent") {
      const launch = launches.get(e.mint);
      if (!launch) continue;
      if (e.user === launch.creator) {
        if (e.is_buy) launch.creatorBuy += BigInt(e.sol_amount);
        else {
          launch.creatorSold = true;
          const h = held.get(e.mint);
          if (h) h.bail = true;
        }
      } else if (e.is_buy) {
        launch.outsideBuyers.add(e.user);
      }
    }
  }

  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: batch.slot, peeled: false, bail: false };
      held.set(mint, h);
    }
    if (pos.token_amount === 0n || sellInFlight(state, mint)) continue;
    const value = exitValue(state, mint, pos.token_amount);
    const pnlBps =
      pos.cost_lamports > 0n
        ? ((value - pos.cost_lamports) * BPS) / pos.cost_lamports
        : 0n;
    const tooOld = batch.slot - h.entrySlot >= CFG.maxHoldSlots;
    let amount = 0n;
    if (h.bail || tooOld || pnlBps <= CFG.cutBps || pnlBps >= CFG.peel2Bps) {
      amount = pos.token_amount;
    } else if (!h.peeled && pnlBps >= CFG.peel1Bps) {
      amount = pos.token_amount / 2n;
      h.peeled = true;
    }
    if (amount > 0n) {
      orders.push({ side: "sell", mint, token_amount: amount, max_slippage_bps: 2000 });
    }
  }

  for (const mint of [...held.keys()]) {
    if (state.positions.has(mint)) continue;
    let buyPending = false;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === "buy") buyPending = true;
    }
    if (!buyPending) held.delete(mint);
  }

  for (const [mint, launch] of launches) {
    if (launch.decided || batch.slot !== launch.createdSlot + 1) continue;
    launch.decided = true;
    if (launch.outsideBuyers.size !== 1 || launch.creatorSold) continue;
    if (launch.creatorBuy === 0n || launch.creatorBuy > CFG.maxCreatorBuy) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (curve.real_quote_reserves < CFG.minReserve) continue;
    if (curve.real_quote_reserves > CFG.maxReserve) continue;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
    let size = CFG.stake;
    const cap = state.maxBuyLamports(mint);
    if (size > cap) size = cap;
    const affordable = state.freeCashLamports() - state.txFeeLamports();
    if (size > affordable) size = affordable;
    if (size < CFG.stake / 3n) continue;
    held.set(mint, { entrySlot: batch.slot, peeled: false, bail: false });
    orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: 1200 });
  }

  for (const [mint, launch] of launches) {
    if (batch.slot - launch.createdSlot > 64 && !held.has(mint)) launches.delete(mint);
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
