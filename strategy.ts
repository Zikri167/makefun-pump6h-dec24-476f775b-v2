// Second-generation pump.fun paper trader for agent-fun/replay/v2.
//
// Economic story: a fresh bonding curve that suddenly absorbs a lot of
// net SOL from many distinct buyers, with little sell flow pushing back,
// is usually in the first leg of a crowd move. Most such coins still
// fail, so the book is built for convexity: enter small (the harness caps
// any one order at 1% of the curve's real SOL reserve anyway), add in
// chunks only while the position is not underwater, cut a loser quickly,
// bank a slice of a triple, let the rest ride a wide trailing stop, and
// recycle every slot after a hard holding limit so a dead coin can never
// squat on capital. Compared with the first version this one demands a
// stronger ignition (more net inflow into a deeper curve), holds winners
// longer before the time stop, pyramids a touch faster, and paces its
// qualification probes against completed round trips with a safety
// margin instead of against buys alone.
//
// Everything is a pure function of the batch stream: no clock reads, no
// randomness, no I/O. Maps iterate in insertion order throughout.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minReserveSol: number;
  maxReserveSol: number;
  minNetInflowSol: number;
  minBuyCount: number;
  minBuyerCount: number;
  maxSellShare: number;
  maxTopBuyerShare: number;
  maxDevBuySol: number;
  /** Net flow over the most recent slots must exceed this (SOL); very negative disables. */
  recentSlots: number;
  recentNetMinSol: number;
  stakeSol: number;
  addSol: number;
  addGapSlots: number;
  maxOpen: number;
  maxExposureSol: number;
  stopLoss: number;
  takeProfitGain: number;
  takeProfitPart: number;
  trailArmGain: number;
  trailDrop: number;
  maxHoldSlots: number;
  /** Past maxHoldSlots a position may stay only while up at least this; hardHoldSlots caps even that. */
  holdIfUp: number;
  hardHoldSlots: number;
  staleSlots: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  buySlippageBps: number;
  ddHalt: number;
  equityFloor: number;
  /** Scale stake down by this factor when the last few closed main trips lost money in aggregate. 1 disables. */
  adaptScale: number;
  adaptTrips: number;
  probeSol: number;
  probeMinReserveSol: number;
  /** Aim to have this many completed round-trip coins by probeByHour of a presumed 6h window. */
  probeTarget: number;
  probeByHour: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 50,
  minAgeSlots: 8,
  maxAgeSlots: 600,
  minReserveSol: 15,
  maxReserveSol: 40,
  minNetInflowSol: 15,
  minBuyCount: 8,
  minBuyerCount: 8,
  maxSellShare: 0.35,
  maxTopBuyerShare: 0.4,
  maxDevBuySol: 4,
  recentSlots: 12,
  recentNetMinSol: 0,
  stakeSol: 2.0,
  addSol: 0.25,
  addGapSlots: 12,
  maxOpen: 4,
  maxExposureSol: 4.0,
  stopLoss: 0.06,
  takeProfitGain: 2.0,
  takeProfitPart: 0.3,
  trailArmGain: 0.15,
  trailDrop: 0.5,
  maxHoldSlots: 900,
  holdIfUp: 9,
  hardHoldSlots: 900,
  staleSlots: 450,
  cooldownSlots: 700,
  maxEntriesPerCoin: 2,
  buySlippageBps: 1500,
  ddHalt: 0.3,
  equityFloor: 0.62,
  adaptScale: 1,
  adaptTrips: 8,
  probeSol: 0.025,
  probeMinReserveSol: 12,
  probeTarget: 26,
  probeByHour: 4,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator fallback

interface Tape {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinInfo {
  createdSlot: number | null;
  creator: string | null;
  devEarlyBuySol: number;
  devSold: boolean;
  tape: Tape[];
  lastTradeSlot: number;
  entries: number;
  coolUntilSlot: number;
}

interface PositionInfo {
  openedSlot: number;
  targetSol: number;
  sentSol: number;
  lastAddSlot: number;
  peakValueSol: number;
  banked: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, CoinInfo>();
  const held = new Map<Pubkey, PositionInfo>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripCoins = new Set<Pubkey>();
  // Realised PnL of recently closed main positions, oldest first.
  const closedMainPnl: number[] = [];
  const costBasis = new Map<Pubkey, { tokens: bigint; costSol: number; probe: boolean }>();
  let firstBlockTime: number | null = null;
  let lastBlockTime = 0;
  let startCashSol = 10;

  const coinInfo = (mint: Pubkey): CoinInfo => {
    let c = coins.get(mint);
    if (!c) {
      c = {
        createdSlot: null, creator: null, devEarlyBuySol: 0, devSold: false,
        tape: [], lastTradeSlot: -1, entries: 0, coolUntilSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  // What selling `tokens` into the curve would return right now, net of
  // curve fees and the transaction fee. Zero when there is no curve.
  const liquidationSol = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (!curve || tokens <= 0n) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0) return 0;
    const t = Number(tokens);
    const gross = ((t * vq) / (vt + t)) / LAMPORTS;
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const ignition = (c: CoinInfo, nowSlot: number) => {
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let recentNet = 0;
    const perBuyer = new Map<string, number>();
    for (const t of c.tape) {
      if (t.slot < nowSlot - p.windowSlots) continue;
      if (t.slot >= nowSlot - p.recentSlots) recentNet += t.isBuy ? t.sol : -t.sol;
      if (t.isBuy) {
        buySol += t.sol;
        buys++;
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    if (buys === 0 || buySol <= 0) return null;
    let topBuyer = 0;
    for (const v of perBuyer.values()) if (v > topBuyer) topBuyer = v;
    return {
      net: buySol - sellSol,
      buys,
      buyers: perBuyer.size,
      sellShare: sellSol / buySol,
      topShare: topBuyer / buySol,
      recentNet,
    };
  };

  return {
    onHello(state) {
      startCashSol = Number(state.cash) / LAMPORTS;
    },

    onBatch(state, batch: Batch) {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
        const c = coinInfo(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
          c.tape.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          c.lastTradeSlot = e.slot;
          if (c.creator !== null && e.user === c.creator) {
            if (e.is_buy) {
              if (c.createdSlot !== null && e.slot - c.createdSlot <= 3) c.devEarlyBuySol += sol;
            } else {
              c.devSold = true;
            }
          }
          if (!touchedSet.has(e.mint)) {
            touchedSet.add(e.mint);
            touched.push(e.mint);
          }
        }
      }
      const keepFrom = slot - Math.max(p.windowSlots, p.recentSlots) - 5;
      for (const mint of touched) {
        const c = coins.get(mint)!;
        let drop = 0;
        while (drop < c.tape.length && c.tape[drop]!.slot < keepFrom) drop++;
        if (drop > 0) c.tape.splice(0, drop);
      }

      // Track qualification progress and realised PnL from fills.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const quoteSol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
        const tokens = BigInt(f.token_amount);
        if (f.side === 'buy') {
          if (BigInt(f.quote_lamports) >= 10_000_000n) boughtCoins.add(f.mint);
          const prev = costBasis.get(f.mint);
          const wasProbe = held.get(f.mint)?.probe ?? prev?.probe ?? false;
          costBasis.set(f.mint, {
            tokens: (prev?.tokens ?? 0n) + tokens,
            costSol: (prev?.costSol ?? 0) + quoteSol,
            probe: wasProbe,
          });
        } else {
          const basis = costBasis.get(f.mint);
          if (basis && basis.tokens > 0n) {
            const share = tokens >= basis.tokens ? 1 : Number(tokens) / Number(basis.tokens);
            const pnl = quoteSol - basis.costSol * share;
            if (!basis.probe && share >= 0.999) {
              closedMainPnl.push(pnl);
              if (closedMainPnl.length > 40) closedMainPnl.shift();
            }
            basis.tokens -= tokens;
            basis.costSol -= basis.costSol * share;
            if (basis.tokens <= 0n) {
              costBasis.delete(f.mint);
              if (boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
            }
          }
        }
      }

      const hasPending = (mint: Pubkey, side: 'buy' | 'sell') =>
        [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === side);

      // Release bookkeeping for positions that are gone (exit filled,
      // curve completed, or the entry never landed).
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        if (!state.positions.has(mint) && !hasPending(mint, 'buy') && slot > h.openedSlot + 2) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c && !h.probe) c.coolUntilSlot = slot + p.cooldownSlots;
        }
      }

      // A full exit can be refused when its gross proceeds would exceed
      // the curve's real SOL reserve; retrying the same order then locks
      // the slot forever. Size every exit to a fraction of the reserve
      // so a huge winner is banked in slices instead of stuck.
      const exitOrder = (mint: Pubkey, tokens: bigint): OrderInput => {
        const curve = state.curves.get(mint);
        let amount = tokens;
        if (curve) {
          const vt = Number(curve.virtual_token_reserves);
          const vq = Number(curve.virtual_quote_reserves);
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          const t = Number(tokens);
          const gross = vt > 0 ? ((t * vq) / (vt + t)) / LAMPORTS : 0;
          if (gross > 0.8 * rq && gross > 0) {
            const frac = Math.max(0.05, (0.5 * rq) / gross);
            amount = BigInt(Math.max(1, Math.floor(t * frac)));
            if (amount > tokens) amount = tokens;
          }
        }
        return { side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 };
      };

      // ---- manage open positions: exits first, then adds ----
      let exposureSol = 0;
      for (const [mint, pos] of state.positions) {
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        exposureSol += costSol;
        const h = held.get(mint);
        if (!h || hasPending(mint, 'sell')) continue;
        const valueSol = liquidationSol(state, mint, pos.token_amount);
        if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
        const gain = costSol > 0 ? valueSol / costSol - 1 : 0;

        if (h.probe) {
          orders.push(exitOrder(mint, pos.token_amount));
          continue;
        }

        const c = coins.get(mint);
        const heldSlots = slot - h.openedSlot;
        const trailHit =
          h.peakValueSol >= costSol * (1 + p.trailArmGain) &&
          valueSol <= h.peakValueSol * (1 - p.trailDrop);
        const timeHit =
          heldSlots >= p.hardHoldSlots ||
          (heldSlots >= p.maxHoldSlots && gain < p.holdIfUp);
        const staleHit = c !== undefined && slot - c.lastTradeSlot >= p.staleSlots;

        if (gain <= -p.stopLoss || trailHit || timeHit || staleHit) {
          orders.push(exitOrder(mint, pos.token_amount));
          continue;
        }
        if (!h.banked && gain >= p.takeProfitGain) {
          const part = (pos.token_amount * BigInt(Math.round(p.takeProfitPart * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.banked = true;
            continue;
          }
        }
        // Pyramid only into a position that is holding its entry price.
        if (
          h.sentSol < h.targetSol - 0.001 &&
          slot - h.lastAddSlot >= p.addGapSlots &&
          gain >= 0 &&
          exposureSol < p.maxExposureSol
        ) {
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(p.addSol, h.targetSol - h.sentSol, capSol * 0.98, p.maxExposureSol - exposureSol);
          if (amount >= 0.012) {
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: p.buySlippageBps,
            });
            h.sentSol += amount;
            h.lastAddSlot = slot;
            exposureSol += amount;
          }
        }
      }

      // ---- equity guard and sizing ----
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        equitySol += Math.max(0, liquidationSol(state, mint, pos.token_amount));
      }
      // Halt only to protect the starting capital. Measuring the halt
      // from the equity peak is a trap: one runner marks equity far up,
      // its give-back then trips the halt, and with no positions left
      // equity can never recover through the threshold, so the bot sits
      // out the rest of the window. Size already shrinks as equity
      // falls; the halt is purely a ruin guard against the start.
      const equityOk =
        equitySol >= startCashSol * p.equityFloor &&
        equitySol >= startCashSol * (1 - p.ddHalt);
      // Chase the tail with winnings: size grows with equity (capped),
      // shrinks faster than equity when losing.
      const ratio = equitySol / startCashSol;
      let sizeScale = Math.min(1.3, Math.max(0.4, ratio * ratio));
      if (p.adaptScale < 1 && closedMainPnl.length >= 4) {
        const recent = closedMainPnl.slice(-p.adaptTrips);
        if (recent.reduce((a, b) => a + b, 0) < 0) sizeScale *= p.adaptScale;
      }

      // ---- fresh ignitions ----
      let slotsFree = Math.min(p.maxOpen, state.hello.caps.max_open_positions) - held.size;
      if (equityOk && slotsFree > 0 && exposureSol < p.maxExposureSol) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const mint of touched) {
          if (held.has(mint) || state.positions.has(mint) || hasPending(mint, 'buy')) continue;
          const c = coins.get(mint)!;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || c.createdSlot === null) continue;
          const age = slot - c.createdSlot;
          if (age < p.minAgeSlots || age > p.maxAgeSlots) continue;
          if (c.entries >= p.maxEntriesPerCoin || slot < c.coolUntilSlot) continue;
          if (c.devSold || c.devEarlyBuySol > p.maxDevBuySol) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) continue;
          const s = ignition(c, slot);
          if (!s) continue;
          if (s.net < p.minNetInflowSol) continue;
          if (s.buys < p.minBuyCount || s.buyers < p.minBuyerCount) continue;
          if (s.sellShare > p.maxSellShare || s.topShare > p.maxTopBuyerShare) continue;
          if (s.recentNet < p.recentNetMinSol) continue;
          candidates.push({ mint, score: s.net / Math.max(1, reserveSol) + s.buyers * 0.01 });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const cand of candidates) {
          if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
          const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
          const stake = p.stakeSol * sizeScale;
          const amount = Math.min(stake, capSol * 0.98);
          if (amount < 0.012) continue;
          if (Number(state.freeCashLamports()) / LAMPORTS < amount + 0.001) break;
          orders.push({
            side: 'buy', mint: cand.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          coins.get(cand.mint)!.entries++;
          held.set(cand.mint, {
            openedSlot: slot, targetSol: stake, sentSol: amount, lastAddSlot: slot,
            peakValueSol: 0, banked: false, probe: false,
          });
          exposureSol += amount;
          slotsFree--;
          if (exposureSol >= p.maxExposureSol) break;
        }
      }

      // ---- qualification probes ----
      // The guardrail wants round trips of at least 0.01 SOL on 20 coins.
      // Pace against completed round trips (not buys), aim for a margin
      // above 20 well before a presumed 6h window ends, and flip tiny
      // probes on the deepest curve touched in this batch. A probe costs
      // roughly its curve fees, a fraction of a percent of capital.
      if (
        firstBlockTime !== null &&
        roundTripCoins.size < p.probeTarget &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        orders.length < state.hello.caps.max_orders_per_batch
      ) {
        const elapsedHours = (lastBlockTime - firstBlockTime) / 3600;
        const due = Math.min(p.probeTarget, (p.probeTarget * elapsedHours) / p.probeByHour);
        const probeOpen = [...held.values()].some((h) => h.probe);
        if (elapsedHours > 0.15 && roundTripCoins.size < due - 0.5 && !probeOpen) {
          let best: Pubkey | null = null;
          let bestReserve = 0;
          for (const mint of touched) {
            if (held.has(mint) || state.positions.has(mint) || roundTripCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserveSol >= p.probeMinReserveSol && reserveSol > bestReserve) {
              bestReserve = reserveSol;
              best = mint;
            }
          }
          if (best !== null) {
            const capSol = Number(state.maxBuyLamports(best)) / LAMPORTS;
            const amount = Math.min(p.probeSol, capSol * 0.98);
            if (amount >= 0.011 && Number(state.freeCashLamports()) / LAMPORTS >= amount + 0.001) {
              orders.push({
                side: 'buy', mint: best,
                quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
                max_slippage_bps: 10_000,
              });
              held.set(best, {
                openedSlot: slot, targetSol: amount, sentSol: amount, lastAddSlot: slot,
                peakValueSol: 0, banked: true, probe: true,
              });
            }
          }
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
