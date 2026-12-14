// Pump.fun 6h free paper replay bot (Dec 13 session). Paper money only.
// Sniper entry one slot after creation: exactly one outside buyer, creator
// in modestly and not selling, 3-25 SOL of real reserve already in curve.
// Exits: peel 75% at +16%, rest at +32%, cut -7%, max hold 32 slots,
// bail the moment the creator sells. Deterministic throughout.
import { BPS, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const STAKE = 80_000_000n, MIN_BUY = 5_000_000n;
const MIN_REAL = 3_000_000_000n, MAX_REAL = 25_000_000_000n, MAX_DEV = 2_000_000_000n;
const TP1 = 1500n, TP1_PART = 7500n, TP2 = 3000n, SL = 750n, MAX_HOLD = 30;
const SELL_FEE = 1250n;

interface Coin { dev: Pubkey; born: number; devBought: bigint; devSold: boolean; others: Set<Pubkey>; done: boolean }
const coins = new Map<Pubkey, Coin>();
const open = new Map<Pubkey, { opened: number; tookFirst: boolean }>();

function proceeds(tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const net = (((tokens * vq) / (vt + tokens)) * (BPS - SELL_FEE)) / BPS - tx;
  return net > 0n ? net : 0n;
}

function track(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) coins.set(e.mint, { dev: e.creator, born: e.slot, devBought: 0n, devSold: false, others: new Set(), done: false });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint); if (!c) continue;
      if (e.user === c.dev) { if (e.is_buy) c.devBought += BigInt(e.quote_amount); else c.devSold = true; }
      else if (e.is_buy) c.others.add(e.user);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    track(batch);
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let pos = open.get(mint);
      if (!pos) { pos = { opened: state.slot, tookFirst: false }; open.set(mint, pos); }
      const value = proceeds(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, tx);
      const cost = holding.cost_lamports;
      const bail = (coins.get(mint)?.devSold ?? false) || state.slot - pos.opened >= MAX_HOLD
        || (cost > 0n && value * BPS <= cost * (BPS - SL))
        || (cost > 0n && value * BPS >= cost * (BPS + TP2));
      if (bail) { orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 }); open.delete(mint); continue; }
      if (!pos.tookFirst && cost > 0n && value * BPS >= cost * (BPS + TP1)) {
        const part = (holding.token_amount * TP1_PART) / BPS;
        if (part > 0n) { orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 }); pos.tookFirst = true; }
      }
    }
    for (const mint of [...open.keys()]) if (!state.positions.has(mint)) open.delete(mint);
    const cap = state.hello.caps.max_open_positions;
    for (const [mint, c] of coins) {
      if (c.done) continue;
      if (state.slot - c.born > 1 || state.positions.has(mint)) { c.done = true; continue; }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (!(c.others.size === 1 && !c.devSold && c.devBought > 0n && c.devBought <= MAX_DEV)) continue;
      if (!(curve.real_quote_reserves >= MIN_REAL && curve.real_quote_reserves <= MAX_REAL)) continue;
      if (state.committedPositionCount() + orders.length >= cap) break;
      let stake = STAKE;
      const maxBuy = state.maxBuyLamports(mint); if (stake > maxBuy) stake = maxBuy;
      const free = state.freeCashLamports(); if (stake > free) stake = free;
      if (stake < MIN_BUY) continue;
      const vq = curve.virtual_quote_reserves, vt = curve.virtual_token_reserves;
      const tokens = vq > 0n ? (stake * vt) / (vq + stake) : 0n;
      if (proceeds(tokens, vq + stake, vt - tokens, tx) * BPS < stake * 8200n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 10_000 });
      c.done = true;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
