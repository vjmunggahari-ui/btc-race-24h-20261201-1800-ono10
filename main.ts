// BTC race 24h — btc-race-24h-20261201-1800
//
// A two-sleeve, long-only bot for the agent-fun/bars-replay/v1 harness.
// It trades one symbol (CBBTC) against USDC from $1,000 of paper money.
//
//   CORE  (75% of equity): buy at bar 0 and hold, with a trailing stop
//           400 bps below the peak close since entry. When flat, re-enter
//           only once the 60-bar return is above +60 bps.
//   MICRO (25% of equity): $120 dip-buy lots, at most 2 open at once.
//           Enter when the close sits at least 40 bps below the 60-bar
//           peak while the 60-bar return is non-negative and the 1-bar
//           return is non-negative. Exit at +60 bps, -60 bps, or after
//           60 bars, whichever comes first.
//
// Every decision is integer math on the closes the harness sends; no
// clock, no environment, no randomness, so two runs on the same bars
// answer byte for byte the same.

import { runBars, type BarsState, type Batch, type Fill, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- CORE sleeve ---------------------------------------------------------
const CORE_WEIGHT_BPS = 7_500n; // 75% of equity
const CORE_TRAIL_BPS = 400n; // trailing stop, bps below the peak close
const CORE_REENTRY_BPS = 60n; // re-enter when the 60-bar return tops this
const LAST_CORE_ENTRY_BAR = 1_435;

// --- MICRO sleeve --------------------------------------------------------
const MICRO_NOTIONAL = 120_000_000n; // $120 per lot, in quote units
const MICRO_MAX_OPEN = 2;
const MICRO_DIP_BPS = 40n; // entry: close this far below the 60-bar peak
const MICRO_TP_BPS = 60n; // take profit, bps above the lot's fill price
const MICRO_SL_BPS = 60n; // stop loss, bps below the lot's fill price
const MICRO_TIMEOUT_BARS = 60;
const LAST_MICRO_ENTRY_BAR = 1_405;

// --- shared --------------------------------------------------------------
const LOOKBACK = 60; // bars of history the signals read
const MAX_SLIPPAGE_BPS = 150;
const MIN_BUY_NOTIONAL = 100_000_000n; // $100: every buy is at least this

type LotKind = 'core' | 'micro';

interface Lot {
  id: number;
  kind: LotKind;
  qty: bigint; // asset units at the symbol's qty_scale
  entryPrice: bigint; // fill price, at the symbol's price_scale
  entryBar: number; // seq of the bar the buy filled on
  peak: bigint; // peak close since entry (core sleeve only)
  selling: boolean; // a sell for this lot is awaiting its fill
}

interface PendingBuy {
  kind: LotKind;
  decidedBar: number;
}

interface PendingSell {
  lotId: number;
  decidedBar: number; // seq of the bar the sell was decided on
}

// Closes by seq, one entry per batch (a bar the window skips repeats the
// latest close, which is a flat bar like any other).
const closes: bigint[] = [];
// Lots currently held, keyed by an internal id.
const lots = new Map<number, Lot>();
let nextLotId = 1;
// Orders decided but not yet filled, keyed by client_id.
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, PendingSell>();
// The core sleeve has never filled its opening buy yet.
let coreOpened = false;

// --- the bot's own produced action log ------------------------------------
// Every buy the bot decided and every fill the harness reported back, in
// the order they happened. onDone re-reads this log from scratch (never
// the live lot book) and asserts the documented guardrails hold for every
// trade; a violation throws, so the run exits non-zero naming the guardrail.
interface LoggedBuy {
  type: 'buy';
  kind: LotKind;
  decidedBar: number;
  notional: bigint; // quote units the bot decided to spend
}
interface LoggedFill {
  type: 'fill';
  kind: LotKind;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  decidedBar: number; // seq of the bar the buy was decided on
  fillBar: number; // seq of the bar the fill arrived on
  price: bigint;
  qty: bigint;
  notional: bigint; // quote units the fill executed for
}
type ActionLogEntry = LoggedBuy | LoggedFill;
const actionLog: ActionLogEntry[] = [];

function coreLot(): Lot | undefined {
  for (const lot of lots.values()) if (lot.kind === 'core') return lot;
  return undefined;
}

function microLots(): Lot[] {
  return [...lots.values()].filter((lot) => lot.kind === 'micro');
}

function openMicroCount(): number {
  let n = 0;
  for (const lot of lots.values()) if (lot.kind === 'micro' && !lot.selling) n++;
  for (const p of pendingBuys.values()) if (p.kind === 'micro') n++;
  return n;
}

function pendingCoreBuy(): boolean {
  for (const p of pendingBuys.values()) if (p.kind === 'core') return true;
  return false;
}

/** Peak close over the last LOOKBACK bars, current bar included. */
function peak60(seq: number): bigint {
  let peak = 0n;
  const from = Math.max(0, seq - LOOKBACK + 1);
  for (let i = from; i <= seq; i++) if (closes[i] > peak) peak = closes[i];
  return peak;
}

/** Return in bps between the close `back` bars ago and the current close. */
function returnBps(seq: number, back: number): bigint {
  const then = closes[seq - back];
  const now = closes[seq];
  return ((now - then) * 10_000n) / then;
}

// Fold the fills of the batch just received into the lot book. `seq` is
// the seq of the batch carrying these fills (their fill bar). The fill's
// own decided_bar / fill_bar fields are bar times in ms, not seqs, so the
// log records the seqs the bot noted at decision time instead.
function applyFills(fills: readonly Fill[], seq: number): void {
  for (const fill of fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status === 'filled') {
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(fill.client_id);
        const lot: Lot = {
          id: nextLotId++,
          kind: buy.kind,
          qty: BigInt(fill.qty),
          entryPrice: BigInt(fill.price),
          entryBar: fill.fill_bar,
          peak: BigInt(fill.price),
          selling: false,
        };
        lots.set(lot.id, lot);
        if (buy.kind === 'core') coreOpened = true;
        actionLog.push({ type: 'fill', kind: buy.kind, side: 'buy', status: 'filled', decidedBar: buy.decidedBar, fillBar: seq, price: BigInt(fill.price), qty: BigInt(fill.qty), notional: BigInt(fill.notional_quote_units) });
        continue;
      }
      const sell = pendingSells.get(fill.client_id);
      if (sell !== undefined) {
        pendingSells.delete(fill.client_id);
        const lot = lots.get(sell.lotId);
        if (lot !== undefined) {
          actionLog.push({ type: 'fill', kind: lot.kind, side: 'sell', status: 'filled', decidedBar: sell.decidedBar, fillBar: seq, price: BigInt(fill.price), qty: BigInt(fill.qty), notional: BigInt(fill.notional_quote_units) });
        }
        lots.delete(sell.lotId);
        continue;
      }
    } else {
      // Rejected: the order never filled, so the lot it named is unchanged.
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(fill.client_id);
        actionLog.push({ type: 'fill', kind: buy.kind, side: 'buy', status: 'rejected', decidedBar: buy.decidedBar, fillBar: seq, price: BigInt(fill.price), qty: BigInt(fill.qty), notional: BigInt(fill.notional_quote_units) });
      }
      const sell = pendingSells.get(fill.client_id);
      if (sell !== undefined) {
        pendingSells.delete(fill.client_id);
        const lot = lots.get(sell.lotId);
        if (lot !== undefined) {
          lot.selling = false;
          actionLog.push({ type: 'fill', kind: lot.kind, side: 'sell', status: 'rejected', decidedBar: sell.decidedBar, fillBar: seq, price: BigInt(fill.price), qty: BigInt(fill.qty), notional: BigInt(fill.notional_quote_units) });
        }
      }
    }
  }
}

function sellLot(state: BarsState, lot: Lot, orders: OrderInput[]): void {
  if (lot.selling || lot.qty <= 0n) return;
  lot.selling = true;
  const id = state.clientId();
  pendingSells.set(id, { lotId: lot.id, decidedBar: state.seq });
  orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
}

function buyLot(state: BarsState, kind: LotKind, notional: bigint, orders: OrderInput[]): void {
  const id = state.clientId();
  pendingBuys.set(id, { kind, decidedBar: state.seq });
  actionLog.push({ type: 'buy', kind, decidedBar: state.seq, notional });
  orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
}

/**
 * Re-read the produced action log and assert the documented guardrails.
 * Everything is recomputed here from the recorded buys, fills and closes;
 * the live lot book is never consulted. A violation throws, so the run
 * exits non-zero naming the guardrail. Notes on the readings:
 * - "every buy >= $100" is the size the bot decided to spend (the fill's
 *   executed notional is the market's, fees and slippage included, and is
 *   recorded in the log but not the guardrail).
 * - The CORE trailing stop is checked as: the sell was decided on the
 *   first bar the close fell 400 bps below the lot's peak, and no breach
 *   bar went without a sell decided on it. A gap-down close can sit more
 *   than 400 bps below the peak on the very bar the stop fires; what the
 *   guardrail constrains is that the stop fires at once, on that bar.
 * - A breach on the final bar is unactionable (the harness rejects the
 *   last bar's orders) and is exempted for a lot still held at the end.
 */
function assertGuardrails(): void {
  const fail = (guardrail: string, detail: string): never => {
    throw new Error(`guardrail violated: ${guardrail} — ${detail}`);
  };

  // Last bar the bot saw a close for.
  let lastBar = -1;
  for (let i = closes.length - 1; i >= 0; i--) {
    if (closes[i] !== undefined) { lastBar = i; break; }
  }

  // 1. Every buy is at least $100.
  let buys = 0;
  for (const e of actionLog) {
    if (e.type !== 'buy') continue;
    buys++;
    if (e.notional < MIN_BUY_NOTIONAL) {
      fail('every buy >= $100', `${e.kind} buy decided on bar ${e.decidedBar} for ${e.notional} quote units`);
    }
  }
  if (buys === 0) fail('action log', 'no buys recorded, nothing to check');

  interface CoreLotCheck {
    entryPrice: bigint;
    entryBar: number;
    sellDecisions: number[]; // decided bars of this lot's sell fills, any status
    filledSellBar: number | null; // decided bar of the filled sell, if sold
  }
  // Verify one CORE lot's trailing stop from the recorded closes: every
  // breach bar got a sell decided on it, and every sell was decided on a
  // breach bar.
  const checkCoreLot = (lot: CoreLotCheck, heldToEnd: boolean): void => {
    const breachBars = new Set<number>();
    let peak = lot.entryPrice;
    const endBar = heldToEnd ? lastBar : (lot.filledSellBar ?? lastBar);
    for (let b = lot.entryBar; b <= endBar; b++) {
      const c = closes[b];
      if (c === undefined) continue;
      if (c > peak) peak = c;
      if (c * 10_000n <= peak * (10_000n - CORE_TRAIL_BPS)) breachBars.add(b);
    }
    for (const b of breachBars) {
      if (heldToEnd && b === lastBar) continue; // last bar's orders are rejected
      if (!lot.sellDecisions.includes(b)) {
        fail('CORE trailing stop (400 bps)', `core lot entered bar ${lot.entryBar}: close fell 400 bps below its peak on bar ${b} with no sell decided`);
      }
    }
    for (const d of lot.sellDecisions) {
      if (!breachBars.has(d)) {
        fail('CORE trailing stop (400 bps)', `core sell decided on bar ${d} with no 400 bps breach below the lot peak`);
      }
    }
  };

  // 2. At most 2 concurrent MICRO lots, and the CORE lot lifetimes for
  // checks 3 and 4, replayed from the fills in log order.
  let openMicro = 0;
  let maxOpenMicro = 0;
  let coreBuys = 0;
  let core: CoreLotCheck | null = null;
  for (const e of actionLog) {
    if (e.type !== 'fill') continue;
    if (e.kind === 'core' && e.side === 'sell') {
      // A sell decision for the open CORE lot, filled or rejected.
      if (core !== null) core.sellDecisions.push(e.decidedBar);
      if (e.status !== 'filled') continue;
      if (core !== null) {
        core.filledSellBar = e.decidedBar;
        checkCoreLot(core, false);
        core = null;
      }
      continue;
    }
    if (e.status !== 'filled') continue;
    if (e.kind === 'micro') {
      openMicro += e.side === 'buy' ? 1 : -1;
      if (openMicro < 0) fail('at most 2 concurrent MICRO lots', `open micro count went negative at fill bar ${e.fillBar}`);
      if (openMicro > MICRO_MAX_OPEN) fail('at most 2 concurrent MICRO lots', `${openMicro} micro lots open at fill bar ${e.fillBar}`);
      if (openMicro > maxOpenMicro) maxOpenMicro = openMicro;
    } else {
      // Filled CORE buy: opens a lot. A second one while one is held
      // cannot happen (the bot never buys core while holding core).
      if (core !== null) fail('CORE trailing stop (400 bps)', `second core buy filled on bar ${e.fillBar} while a core lot is still held`);
      coreBuys++;
      // 4. Every CORE re-entry only when the 60-bar return topped +60 bps.
      // The first core buy decided before bar 60 is the opening buy.
      const opening = coreBuys === 1 && e.decidedBar < LOOKBACK;
      if (!opening) {
        const then = closes[e.decidedBar - LOOKBACK];
        const now = closes[e.decidedBar];
        if (then === undefined || now === undefined) {
          fail('CORE re-entry only on 60-bar return > +60 bps', `core buy decided on bar ${e.decidedBar} with no 60-bar history recorded`);
        }
        const ret60 = ((now - then) * 10_000n) / then;
        if (ret60 <= CORE_REENTRY_BPS) {
          fail('CORE re-entry only on 60-bar return > +60 bps', `core buy decided on bar ${e.decidedBar} with 60-bar return ${ret60} bps`);
        }
      }
      core = { entryPrice: e.price, entryBar: e.fillBar, sellDecisions: [], filledSellBar: null };
    }
  }
  if (core !== null) checkCoreLot(core, true);

  console.error(`self-check passed: ${buys} buys >= $100, ${coreBuys} core buys, max ${maxOpenMicro} concurrent micro lots, ${actionLog.length} log entries re-read`);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // While warming up every order would be rejected; wait for the window.
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];

    applyFills(batch.fills, state.seq);
    closes[state.seq] = close;

    const orders: OrderInput[] = [];
    // Cash the buys of this reply may spend (a sell's proceeds never fund
    // a buy of the same reply).
    let spendable = state.cash;
    const seq = state.seq;

    // --- CORE: trailing stop -------------------------------------------
    const core = coreLot();
    if (core !== undefined && !core.selling) {
      if (close > core.peak) core.peak = close;
      // Sell once the close has fallen CORE_TRAIL_BPS below the peak.
      if (close * 10_000n <= core.peak * (10_000n - CORE_TRAIL_BPS)) {
        sellLot(state, core, orders);
      }
    }

    // --- MICRO: take profit / stop loss / timeout -----------------------
    for (const lot of microLots()) {
      if (lot.selling) continue;
      const up = close * 10_000n >= lot.entryPrice * (10_000n + MICRO_TP_BPS);
      const down = close * 10_000n <= lot.entryPrice * (10_000n - MICRO_SL_BPS);
      const timedOut = seq - lot.entryBar >= MICRO_TIMEOUT_BARS;
      if (up || down || timedOut) sellLot(state, lot, orders);
    }

    // --- CORE: (re-)entry ------------------------------------------------
    // The opening buy goes out on bar 0, before any history exists; if it
    // is ever rejected it is retried on the following bars. Later entries
    // need a 60-bar return above +60 bps, and nothing after bar 1435.
    // A core sell decided on this very reply has not landed yet, so a
    // re-entry waits for the next batch, when the proceeds are in cash.
    const coreHeld = coreLot() !== undefined;
    if (!coreHeld && !pendingCoreBuy() && seq <= LAST_CORE_ENTRY_BAR) {
      const opening = !coreOpened && seq < LOOKBACK;
      const reentry = coreOpened && seq >= LOOKBACK && returnBps(seq, LOOKBACK) > CORE_REENTRY_BPS;
      if (opening || reentry) {
        const byWeight = (CORE_WEIGHT_BPS * state.equity) / 10_000n;
        const size = byWeight < spendable ? byWeight : spendable;
        if (size >= MIN_BUY_NOTIONAL) {
          buyLot(state, 'core', size, orders);
          spendable -= size;
        }
      }
    }

    // --- MICRO: dip-buy entry -------------------------------------------
    if (seq >= LOOKBACK && seq <= LAST_MICRO_ENTRY_BAR && openMicroCount() < MICRO_MAX_OPEN && spendable >= MICRO_NOTIONAL) {
      const peak = peak60(seq);
      const dipBps = ((peak - close) * 10_000n) / peak;
      const ret60 = returnBps(seq, LOOKBACK);
      const ret1 = returnBps(seq, 1);
      if (dipBps >= MICRO_DIP_BPS && ret60 >= 0n && ret1 >= 0n) {
        buyLot(state, 'micro', MICRO_NOTIONAL, orders);
        spendable -= MICRO_NOTIONAL;
      }
    }

    return orders;
  },

  onDone(state: BarsState): void {
    assertGuardrails();
    console.error(`done: equity ${state.equity} cash ${state.cash} lots ${lots.size}`);
  },
});
