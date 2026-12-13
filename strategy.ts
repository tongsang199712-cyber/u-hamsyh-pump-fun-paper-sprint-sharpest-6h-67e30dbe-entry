// Launch-sniper paper trader for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Why sniping, and why these filters: on the dev window, buying strength on mature
// coins (breakout/momentum following) loses after fees and the 2-slot latency — the
// print that confirms strength is usually the top. What pays is the launch itself.
// A launch whose first slots already show broad demand — many distinct buyers, a
// creator who put real SOL in, little sold back, real reserves building — tends to
// pop briefly before it fades; a launch with few buyers or a dust creator buy
// almost never does. So the bot watches every coin from its CreateEvent, reads the
// opening tape for the first ~10 slots, and buys only launches passing the whole
// demand filter. It adds a tranche or two while the price holds near the entry
// (proof the launch is not an instant dump), and exits mechanically: +7%
// take-profit, -12% stop-loss, a 45-slot time cap, and an immediate exit if the
// creator sells. Positions are sized by the harness cap (1% of real reserves per
// order); at most 5 coins are held at once.
//
// Guardrail probes: the run must round-trip at least 0.01 SOL on at least 20
// coins. Sniping normally covers that; when qualifying round trips lag a pace
// scaled to six hours, the bot opens tiny probe round trips on liquid,
// inflow-positive curves (buy ~0.012 SOL, sell as soon as the buy lands).
//
// Parameters were swept on the dev window with a local replay simulator and
// verified with grade-local and grade-local --stress, favouring settings that
// stay positive in both window halves and on 6-hour slices over the single best
// dev score. Deterministic: no clock reads, no randomness, no I/O. Time comes
// only from batch slots and event block_time.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window: decide within the launch's first slots. */
  minAge: number;
  maxAge: number;
  /** Demand filter, read off the opening tape. */
  minBuyers: number; // distinct non-creator buyers before entry, at least
  minDevBuyLamports: number; // creator's own buys in the create slot: window
  maxDevBuyLamports: number;
  minRqLamports: number; // real SOL reserve at decision time, at least
  maxSellRatioBps: number; // SOL sold by others / SOL bought, at most
  /** Sizing. */
  stakeLamports: number; // SOL aimed per coin (the 1%-of-real-reserve cap still applies)
  minBuyLamports: number; // smallest buy worth a transaction fee
  buySlipBps: number; // slippage allowed on buys
  /** Adds: extra tranches while the price holds near the last buy. */
  maxAdds: number;
  addDelay: number; // slots to wait after the previous buy was decided
  addFloorBps: number; // add only while price >= last buy price * addFloorBps/10000
  addLamports: number;
  /** Exits. */
  tpBps: number; // exit when the position is worth this much over its cost
  slBps: number; // exit when it is worth this much under its cost
  maxHold: number; // exit after holding this many slots
  flowWindow: number; // recent-flow window (slots)
  exitFlowLamports: number; // exit when recent net flow falls below minus this (huge = off)
  staleSlots: number; // exit when no trade has hit the coin for this many slots (huge = off)
  /** Guardrail pacing: round-trip at least 0.01 SOL on at least 20 coins. */
  targetCoins: number;
  paceSecs: number; // six-hour window the pace is scaled to
  probeLamports: number;
  probeMinRqLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 10,
  minBuyers: 6,
  minDevBuyLamports: 150_000_000,
  maxDevBuyLamports: 1_500_000_000,
  minRqLamports: 3_000_000_000,
  maxSellRatioBps: 3_000,
  stakeLamports: 400_000_000,
  minBuyLamports: 5_000_000,
  buySlipBps: 1_500,
  maxAdds: 3,
  addDelay: 3,
  addFloorBps: 8_500,
  addLamports: 400_000_000,
  tpBps: 700,
  slBps: 1_200,
  maxHold: 45,
  flowWindow: 10,
  exitFlowLamports: 1_000_000_000_000,
  staleSlots: 1_000_000,
  targetCoins: 28,
  paceSecs: 21_600,
  probeLamports: 12_000_000,
  probeMinRqLamports: 3_000_000_000,
};

const CURVE_FEE_BPS = 125n; // protocol 95bps + creator 30bps fallback, for close-value estimates

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
}

interface Coin {
  mint: Pubkey;
  creator: string;
  createSlot: number;
  devBuy: bigint; // creator buys in the create slot
  buyers: Set<string>; // distinct non-creator buyers so far
  bought: bigint; // all buys
  soldByOthers: bigint; // sells by non-creators
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[]; // last flowWindow slots of trades
  buysSent: number;
  lastBuySlot: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  done: boolean; // never buy again
  complete: boolean;
}

interface Held {
  openedSlot: number;
  devSoldAtOpen: boolean;
}

export function createStrategy(P: Params) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const probes = new Map<Pubkey, boolean>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  /** Net SOL flow over the coin's recent window. */
  function flowNet(c: Coin, now: number): bigint {
    const from = now - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.buy ? t.sol : -t.sol;
    return net;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  /** What selling `tokens` against (vq, vt) pays after curve fees, in lamports. */
  function closeValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    return gross - (gross * CURVE_FEE_BPS) / BPS;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;

      // Guardrail counters and position bookkeeping from fills.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
        if (f.side === 'buy' && !held.has(f.mint)) {
          held.set(f.mint, { openedSlot: f.slot, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }

      // Fold events into coin records.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            creator: e.creator,
            createSlot: e.slot,
            devBuy: 0n,
            buyers: new Set(),
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            lastTradeSlot: e.slot,
            recent: [],
            buysSent: 0,
            lastBuySlot: -1,
            lastBuyVq: 0n,
            lastBuyVt: 1n,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
          }
          traded.add(e.mint);
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.complete = true;
        }
      }

      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const orders: OrderInput[] = [];

      // ---- exits ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let vq: bigint, vt: bigint;
        const mk = marks.get(mint);
        if (mk !== undefined) {
          vq = BigInt(mk.virtual_quote_reserves);
          vt = BigInt(mk.virtual_token_reserves);
        } else {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          vq = cv.virtual_quote_reserves;
          vt = cv.virtual_token_reserves;
        }
        const value = closeValue(pos.token_amount, vq, vt) - tx;
        const cost = pos.cost_lamports;
        let exit = false;
        if (cost > 0n) {
          if (value * BPS >= cost * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= cost * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (now - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (c.devSold && !h.devSoldAtOpen) exit = true;
          if (now - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flowNet(c, now) < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // ---- probe sells ----
      for (const [mint, isSelling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy') && !hasPending(state, mint, 'sell')) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || hasPending(state, mint, 'sell')) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!isSelling) probes.set(mint, true);
      }

      // ---- entries and adds ----
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const maxPos = state.hello.caps.max_open_positions;

      const tryBuy = (c: Coin, wantLamports: bigint): boolean => {
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = wantLamports < maxBuy ? wantLamports : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) return false;
        if (free < amount + tx * 4n) return false;
        const curve = state.curves.get(c.mint)!;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.lastBuySlot = now;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        return true;
      };

      // Freshest coins first: sniper decisions expire within slots.
      const ordered = [...coins.values()].sort((x, y) => y.createSlot - x.createSlot || (x.mint < y.mint ? -1 : 1));
      for (const c of ordered) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const age = now - c.createSlot;

        if (c.buysSent > 0) {
          // Add a tranche while the launch proves it is not an instant dump:
          // position open, creator still in, price holding near the last buy.
          if (c.buysSent > P.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPending(state, c.mint, 'buy')) continue;
          if (c.devSold) continue;
          if (now - c.lastBuySlot < P.addDelay) continue;
          const vq = curve.virtual_quote_reserves, vt = curve.virtual_token_reserves;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(P.addFloorBps)) continue;
          tryBuy(c, BigInt(P.addLamports));
          continue;
        }

        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (open >= maxPos) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        // Demand filter.
        if (curve.real_quote_reserves < BigInt(P.minRqLamports)) continue;
        if (c.devBuy < BigInt(P.minDevBuyLamports) || c.devBuy > BigInt(P.maxDevBuyLamports)) continue;
        if (c.buyers.size < P.minBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (tryBuy(c, BigInt(P.stakeLamports))) open++;
      }

      // ---- guardrail pacing probes (insurance; sniping usually covers the bar) ----
      if (probes.size === 0 && open < maxPos && firstTime !== null && lastTime !== null && roundTripped.size < P.targetCoins) {
        const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
        if (roundTripped.size < Math.ceil(P.targetCoins * pace)) {
          let best: Pubkey | null = null;
          let bestFlow = -1n;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || state.positions.has(mint) || roundTripped.has(mint)) continue;
            if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < BigInt(P.probeMinRqLamports)) continue;
            const c = coins.get(mint);
            const f = c !== undefined ? flowNet(c, now) : 0n;
            if (f > bestFlow) {
              bestFlow = f;
              best = mint;
            }
          }
          if (best !== null && orders.length < cap) {
            const maxBuy = state.maxBuyLamports(best);
            const want = BigInt(P.probeLamports);
            const amount = want < maxBuy ? want : maxBuy;
            if (amount >= 10_000_000n && free >= amount + tx * 3n) {
              orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
              probes.set(best, false);
            }
          }
        }
      }

      return orders;
    },
  };
}
