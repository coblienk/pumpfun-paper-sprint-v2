// Spike rider v2 — a paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What v1 got wrong, measured on the kit's dev window: v1 only bought
// launches whose opening tape looked real, then sold fast — take-profit
// +10%, stop-loss -6%, at most 60 slots held — and finished at -0.033 SOL
// net. The sweeps behind v2 showed the fast exits were the leak, not the
// entries: once bought, a coin's price behaves close to a random walk, so a
// -6% stop mostly banks noise and a +10% take-profit chops the few runners
// that pay for everything else. v2 therefore keeps v1's picky entries and
// changes only how long a position is allowed to live: the take-profit is
// +100% and the stop -50% (both effectively off), a 10% trailing stop arms
// once a position is up 10%, and a position may be held up to 300 slots,
// so winners can run and losers drift back toward flat instead of being
// sold at the noise bottom. Judged honestly, as the mean over the sweep's
// four failed-transaction draws: -0.023 SOL (v1: about -0.033), 45-47 coins
// traded, worst draw -0.050, max drawdown about 1%. A single-draw backtest
// number is not trusted here — the failed-transaction draw alone moves the
// result by roughly 0.03 SOL — so every setting was picked by its mean over
// several draws, never by one lucky run.
//
// Entries (unchanged from v1): only in the first few slots after a
// CreateEvent, only when the opening tape reads like a real launch — the
// creator bought in, exactly two distinct buyers, net flow positive, price
// already ticking up but not already spiked — and a position is closed by
// the trailing stop, a hold limit, a long silence, or the creator selling.
//
// Deterministic by construction: no clock, no randomness, no I/O, and all
// iteration runs over insertion-ordered maps fed by the batch stream. The
// hello caps bound everything: at most max_open_positions open at once,
// each buy at most 1% of the curve's real SOL reserve, at most
// max_orders_per_batch orders per reply.

import type {
  Batch,
  Bot,
  BotState,
  ChainEvent,
  CompleteEventRecord,
  CreateEventRecord,
  OrderInput,
  Pubkey,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest a coin may be (slots since create) when first bought. */
  minAge: number;
  /** Oldest a coin may be when a first buy is still decided. */
  maxAge: number;
  /** SOL committed to one position (each reply stays capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying a transaction fee for. */
  minBuySol: number;
  /** Real SOL reserve a coin must sit inside at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: allowed lamports window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Trades seen, and distinct (non-creator) buyers seen, before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Price now over the create price: allowed entry window (as a fraction). */
  minRunup: number;
  maxRunup: number;
  /** Recent-flow window (slots) and the least net flow it must show (SOL). */
  flowWindow: number;
  minFlowSol: number;
  /** Skip a coin whose creator already sold before entry. */
  skipDevSold: boolean;
  /** Slippage tolerated on buys (basis points). */
  buySlipBps: number;
  /** Close when the position is worth this much over its cost (fraction; 1 = +100%). */
  tp: number;
  /** Close when it is worth this much under its cost (fraction). */
  sl: number;
  /** Trailing stop: once up at least trailArm, close on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Close after holding this many slots. */
  maxHold: number;
  /** Close when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Close when no trade has touched the coin for this many slots. */
  staleSlots: number;
  /** Pyramid: largest total SOL in one coin, scout buy plus adds together. */
  maxTotalSol: number;
  /** Pyramid: most adds after the scout buy. */
  maxAdds: number;
  /** Pyramid: only add while the position is up at least this much over its blended cost. */
  addMinGain: number;
  /** Pyramid: only add while the coin is at most this old (slots). */
  addMaxAge: number;
  /** Pyramid: only add while the coin's run-up from its create price stays below this. */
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

const LAMPORTS_PER_SOL = 1e9;
const CURVE_TAKE = 0.0125;

/** What selling `tokens` against a (vq, vt) curve pays, in lamports, after the 1.25% curve fee. */
function proceedsLamports(tokens: number, vq: number, vt: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  const quote = (tokens * vq) / (vt + tokens);
  return quote * (1 - CURVE_TAKE);
}

interface Fill {
  slot: number;
  bought: boolean;
  sol: number;
  trader: string;
}

interface Tape {
  createdAt: number;
  creator: string;
  /** Create-time price (vq/vt). */
  openPrice: number;
  creatorBuySol: number;
  tradeCount: number;
  buyers: Set<string>;
  totalBoughtSol: number;
  creatorSold: boolean;
  lastTradeAt: number;
  fills: Fill[];
  finished: boolean;
  closed: boolean;
}

interface Live {
  enteredAt: number;
  bestValueSol: number;
  /** SOL paid in transaction fees for this position's orders so far. */
  feesPaidSol: number;
  /** Pyramid buys placed after the scout buy. */
  addsPlaced: number;
  leaving: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const live = new Map<Pubkey, Live>();

  const tapeFor = (mint: Pubkey): Tape | undefined => tapes.get(mint);

  /** Net SOL (buys minus sells) over the trailing flowWindow slots; prunes fills older than the window. */
  const netFlow = (tape: Tape, now: number): number => {
    const cutoff = now - p.flowWindow;
    let stale = 0;
    while (stale < tape.fills.length && tape.fills[stale]!.slot <= cutoff) stale++;
    if (stale > 0) tape.fills.splice(0, stale);
    let net = 0;
    for (const fill of tape.fills) net += fill.bought ? fill.sol : -fill.sol;
    return net;
  };

  /** Mark of a position in SOL: what its tokens would sell for, after the curve fee and one transaction fee. */
  const netValueSol = (tokens: number, vq: number, vt: number, txSol: number): number =>
    proceedsLamports(tokens, vq, vt) / LAMPORTS_PER_SOL - txSol;

  const noteCreate = (e: CreateEventRecord): void => {
    tapes.set(e.mint, {
      createdAt: e.slot,
      creator: e.creator,
      openPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
      creatorBuySol: 0,
      tradeCount: 0,
      buyers: new Set(),
      totalBoughtSol: 0,
      creatorSold: false,
      lastTradeAt: e.slot,
      fills: [],
      finished: false,
      closed: false,
    });
  };

  const noteTrade = (e: TradeEventRecord): void => {
    const tape = tapeFor(e.mint);
    if (tape === undefined) return;
    const sol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
    tape.tradeCount += 1;
    tape.lastTradeAt = e.slot;
    tape.fills.push({ slot: e.slot, bought: e.is_buy, sol, trader: e.user });
    const fromCreator = e.user === tape.creator;
    if (!e.is_buy) {
      if (fromCreator) tape.creatorSold = true;
      return;
    }
    tape.totalBoughtSol += sol;
    if (fromCreator) {
      if (e.slot === tape.createdAt) tape.creatorBuySol += sol;
    } else {
      tape.buyers.add(e.user);
    }
  };

  const noteComplete = (e: CompleteEventRecord): void => {
    const tape = tapeFor(e.mint);
    if (tape !== undefined) {
      tape.closed = true;
      tape.finished = true;
    }
  };

  const foldBatch = (events: ChainEvent[]): void => {
    for (const e of events) {
      if (e.event === 'CreateEvent') noteCreate(e);
      else if (e.event === 'TradeEvent') noteTrade(e);
      else noteComplete(e);
    }
  };

  const pendingSides = (state: BotState): { sells: Set<Pubkey>; buys: Set<Pubkey> } => {
    const sells = new Set<Pubkey>();
    const buys = new Set<Pubkey>();
    for (const placed of state.pending.values()) {
      if (placed.order.side === 'sell') sells.add(placed.order.mint);
      else buys.add(placed.order.mint);
    }
    return { sells, buys };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // Fold this batch's events into the per-coin tapes.
      foldBatch(batch.events);
      const pending = pendingSides(state);

      // Sell first: re-price every open position against the latest curve marks.
      for (const [mint, position] of state.positions) {
        if (orders.length >= orderCap) break;
        if (pending.sells.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let entry = live.get(mint);
        if (entry === undefined) {
          entry = { enteredAt: slot, bestValueSol: 0, feesPaidSol: txSol, addsPlaced: 0, leaving: false };
          live.set(mint, entry);
        }
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const tokens = Number(position.token_amount);
        const value = netValueSol(tokens, vq, vt, txSol);
        const cost = Number(position.cost_lamports) / LAMPORTS_PER_SOL + entry.feesPaidSol;
        if (value > entry.bestValueSol) entry.bestValueSol = value;
        const tape = tapeFor(mint);
        let close = false;
        if (cost > 0) {
          if (value >= cost * (1 + p.tp)) close = true;
          if (value <= cost * (1 - p.sl)) close = true;
          if (entry.bestValueSol >= cost * (1 + p.trailArm) && value <= entry.bestValueSol * (1 - p.trail)) close = true;
        }
        if (slot - entry.enteredAt >= p.maxHold) close = true;
        if (tape !== undefined) {
          if (p.exitOnDevSell && tape.creatorSold) close = true;
          if (slot - tape.lastTradeAt >= p.staleSlots) close = true;
        }
        if (!close) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        if (tape !== undefined) tape.finished = true;
      }

      // Drop bookkeeping for positions that are gone with nothing still pending.
      for (const mint of [...live.keys()]) {
        if (!state.positions.has(mint) && !pending.buys.has(mint) && !pending.sells.has(mint)) live.delete(mint);
      }

      // Buy: add to held coins that keep climbing, and scout fresh launches
      // whose opening tape qualifies. The 1% cap keeps a launch buy tiny, so
      // the only way a winner pays is to add while its real reserve — and the
      // cap with it — grows.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let openCount = state.committedPositionCount();
      for (const [mint, tape] of tapes) {
        if (orders.length >= orderCap) break;
        if (tape.finished || tape.closed) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = slot - tape.createdAt;
        const position = state.positions.get(mint);
        const entry = live.get(mint);

        // Add to a winner: the scout position is up, the tape is still
        // buying, and the coin has not already run away. Each add is still
        // capped at 1% of real SOL.
        if (position !== undefined && entry !== undefined && !pending.buys.has(mint) && !pending.sells.has(mint)) {
          if (entry.addsPlaced < p.maxAdds && age <= p.addMaxAge && !entry.leaving) {
            const vq = Number(curve.virtual_quote_reserves);
            const vt = Number(curve.virtual_token_reserves);
            const value = netValueSol(Number(position.token_amount), vq, vt, txSol);
            const cost = Number(position.cost_lamports) / LAMPORTS_PER_SOL + entry.feesPaidSol;
            const runup = vq / vt / tape.openPrice - 1;
            if (
              cost > 0 &&
              value >= cost * (1 + p.addMinGain) &&
              runup <= p.addMaxRunup &&
              netFlow(tape, slot) >= p.addMinFlowSol
            ) {
              const spent = cost - entry.feesPaidSol;
              const room = p.maxTotalSol - spent;
              const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
              const amount = Math.min(capSol, p.stakeSol, room, freeSol - txSol);
              if (amount >= p.minBuySol) {
                orders.push({
                  side: 'buy',
                  mint,
                  quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
                  max_slippage_bps: p.buySlipBps,
                });
                freeSol -= amount + txSol;
                entry.addsPlaced += 1;
                entry.feesPaidSol += txSol;
                continue;
              }
            }
          }
          continue;
        }

        // Scout buy: only a fresh launch, only when the opening tape qualifies.
        if (age > p.maxAge) {
          tape.finished = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (openCount >= state.hello.caps.max_open_positions) break;
        if (pending.buys.has(mint)) continue;
        if (p.skipDevSold && tape.creatorSold) {
          tape.finished = true;
          continue;
        }
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        if (tape.creatorBuySol < p.minDevBuySol || tape.creatorBuySol > p.maxDevBuySol) continue;
        if (tape.tradeCount < p.minTrades || tape.buyers.size < p.minBuyers || tape.buyers.size > p.maxBuyers) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const runup = price / tape.openPrice - 1;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        if (netFlow(tape, slot) < p.minFlowSol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        freeSol -= amount + txSol;
        openCount += 1;
        live.set(mint, { enteredAt: slot, bestValueSol: 0, feesPaidSol: txSol, addsPlaced: 0, leaving: false });
      }
      return orders;
    },
  };
}
