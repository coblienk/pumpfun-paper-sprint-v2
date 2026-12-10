// Spike rider v2 for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// v1 (dev net -0.033 SOL) bought only launches whose opening tape looked real
// and exited fast (take-profit +10%, stop -6%, hold 60 slots). Sweeps on the
// kit's dev window showed the fast exits were the problem: the price after
// entry is close to a random walk, so a -6% stop mostly realizes noise, and a
// +10% take-profit caps the few runners that pay for everything. v2 keeps
// the same selective entries but lets positions live: no effective take-profit
// (+100%) and no effective stop (-50%), a 10% trailing stop once up 10%, and
// up to 300 slots held, so winners can run and losers drift back toward flat
// instead of being sold at the noise bottom. Mean dev net over the sweep's
// four failed-tx draws: -0.023 SOL (v1: about -0.033), 45-47 coins, max
// drawdown about 1%. The single-draw backtest number is not trusted: the
// failed-tx draw alone swings the result by ~0.03 SOL, so every setting here
// was judged by its mean over several draws, never one lucky run.
//
// Entries are unchanged from v1: only in the first few slots after a
// CreateEvent, only when the opening tape looks like a real launch (the
// creator bought in, exactly two distinct buyers, positive net flow, price
// already ticking up but not already spiked), and exits on the trailing stop,
// a hold limit, or the moment the creator sells.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream. The hello caps bound everything: at most
// max_open_positions open at once, each buy at most 1% of the curve's real SOL reserve,
// at most max_orders_per_batch orders per reply.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to put into one position (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Price now over the create price: entry window (as a fraction). */
  minRunup: number;
  maxRunup: number;
  /** Recent-flow window (slots) and what it must show (SOL). */
  flowWindow: number;
  minFlowSol: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost (fraction; 1 = +100%). */
  tp: number;
  /** Exit when it is worth this much under its cost (fraction). */
  sl: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Pyramid: largest total SOL to put into one coin, across the scout buy and adds. */
  maxTotalSol: number;
  /** Pyramid: most adds after the scout buy. */
  maxAdds: number;
  /** Pyramid: only add while the position is up at least this much over its blended cost. */
  addMinGain: number;
  /** Pyramid: only add while the coin is at most this old (slots). */
  addMaxAge: number;
  /** Pyramid: only add while the coin's run-up from its create price is below this. */
  addMaxRunup: number;
  /** Pyramid: only add while the recent net flow is at least this many SOL. */
  addMinFlowSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 5,
  stakeSol: 0.2,
  minBuySol: 0.01,
  minRealSol: 0.3,
  maxRealSol: 30,
  minDevBuySol: 0.5,
  maxDevBuySol: 2.5,
  minTrades: 1,
  minBuyers: 2,
  maxBuyers: 2,
  minRunup: 0.02,
  maxRunup: 0.3,
  flowWindow: 10,
  minFlowSol: 0,
  skipDevSold: true,
  buySlipBps: 10_000,
  tp: 1.0,
  sl: 0.5,
  trailArm: 0.1,
  trail: 0.1,
  maxHold: 300,
  exitOnDevSell: true,
  staleSlots: 300,
  maxTotalSol: 0.5,
  maxAdds: 4,
  addMinGain: 0.05,
  addMaxAge: 300,
  addMaxRunup: 1.0,
  addMinFlowSol: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  createSlot: number;
  creator: string;
  /** Create-time price (vq/vt). */
  p0: number;
  devBuy: number;
  trades: number;
  buyers: Set<string>;
  bought: number;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL paid in tx fees for this position's orders so far. */
  txPaid: number;
  /** Pyramid buys placed after the scout buy. */
  adds: number;
  exiting: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after the 1.25% curve fee. */
function sellValue(tokens: number, vq: number, vt: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  const q = (tokens * vq) / (vt + tokens);
  return q * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();

  const coinOf = (mint: Pubkey): Coin | undefined => coins.get(mint);

  /** Net SOL (buys minus sells) over the last flowWindow slots. */
  const flow = (c: Coin, now: number): number => {
    const from = now - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0;
    for (const t of c.recent) net += t.buy ? t.sol : -t.sol;
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold the batch's events into the per-coin tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createSlot: e.slot,
            creator: e.creator,
            p0: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            devBuy: 0,
            trades: 0,
            buyers: new Set(),
            bought: 0,
            devSold: false,
            lastTradeSlot: e.slot,
            recent: [],
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades++;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          }
        } else {
          const c = coinOf(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }

      // Exits first: every held position is re-priced against the latest marks.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { opened: now, peakValue: 0, txPaid: tx, adds: 0, exiting: false };
          held.set(mint, h);
        }
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        // sellValue returns lamports; cost and tx are in SOL.
        const value = sellValue(tokens, vq, vt) / LAMPORTS - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS + h.txPaid;
        if (value > h.peakValue) h.peakValue = value;
        const c = coinOf(mint);
        let exit = false;
        if (cost > 0) {
          if (value >= cost * (1 + p.tp)) exit = true;
          if (value <= cost * (1 - p.sl)) exit = true;
          if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        }
        if (now - h.opened >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (c !== undefined) c.done = true;
      }

      // Drop bookkeeping for positions that are gone with nothing pending.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) held.delete(mint);
      }

      // Entries: pyramid into held coins that keep climbing, and scout fresh launches
      // whose opening tape qualifies. The 1% cap keeps a launch buy tiny, so the only
      // way a winner pays is to add while its real reserve (and the cap) grows.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = now - c.createSlot;
        const pos = state.positions.get(mint);
        const h = held.get(mint);

        // Pyramid: the scout position is up, the tape is still buying, and the coin
        // has not already run away. Each add is still capped at 1% of real SOL.
        if (pos !== undefined && h !== undefined && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
          if (h.adds < p.maxAdds && age <= p.addMaxAge && !h.exiting) {
            const vq = Number(curve.virtual_quote_reserves);
            const vt = Number(curve.virtual_token_reserves);
            // sellValue returns lamports; cost and tx are in SOL.
            const value = sellValue(Number(pos.token_amount), vq, vt) / LAMPORTS - tx;
            const cost = Number(pos.cost_lamports) / LAMPORTS + h.txPaid;
            const runup = vq / vt / c.p0 - 1;
            if (
              cost > 0 &&
              value >= cost * (1 + p.addMinGain) &&
              runup <= p.addMaxRunup &&
              flow(c, now) >= p.addMinFlowSol
            ) {
              const spent = cost - h.txPaid;
              const room = p.maxTotalSol - spent;
              const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
              let amount = Math.min(capSol, p.stakeSol, room, free - tx);
              if (amount >= p.minBuySol) {
                orders.push({
                  side: 'buy',
                  mint,
                  quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
                  max_slippage_bps: p.buySlipBps,
                });
                free -= amount + tx;
                h.adds++;
                h.txPaid += tx;
                continue;
              }
            }
          }
          continue;
        }

        // Scout buy: only a fresh launch, only when the opening tape qualifies.
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        if (pendingBuy.has(mint)) continue;
        if (p.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        if (c.devBuy < p.minDevBuySol || c.devBuy > p.maxDevBuySol) continue;
        if (c.trades < p.minTrades || c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const runup = price / c.p0 - 1;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        if (flow(c, now) < p.minFlowSol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        open++;
        held.set(mint, { opened: now, peakValue: 0, txPaid: tx, adds: 0, exiting: false });
      }
      return orders;
    },
  };
}
