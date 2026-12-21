// Hourly SOL/USDC Paper Trading Challenge (Dec 21) — dip-buying mean-reversion bot.
//
// Strategy (chosen by backtest on the kit's dev window, 136 hourly bars, 7 symbols,
// $10,000 paper capital, 10 bps fee + 5 bps slippage + pool-depth price impact,
// orders decided on bar k filling at bar k+1's open):
//   Variant A, cross-sectional momentum (top 3 by trailing 12-bar return, rebalance
//     every 12 bars): full-window net PnL -$150, max drawdown 4.6%; mean -$109 over
//     nine rolling 72-bar sub-windows. Buy-and-hold: -$869, drawdown 10.9%.
//   Variant B, dip-buying mean reversion (this bot): full-window net PnL +$499,
//     max drawdown 5.5%, 36 trades (measured by driving this exact bot through a
//     local replay of the dev bars); mean +$106 over five rolling 72-bar
//     sub-windows. Hourly crypto bars in the dev window mean-revert more than
//     they trend, so B was shipped. These are in-sample numbers, not a live
//     expectation.
//
// Rules of B:
//   - Entry: a symbol whose close is >1.5% below its close 6 bars ago is a dip
//     candidate; buy the deepest dips first, at most 4 open positions, each buy
//     sized min(cash / buys, 24.5% of equity) so it stays under the 25% weight cap
//     even if the fill price moves. No buys on a bar that also sells (a sell's
//     proceeds cannot fund a same-reply buy).
//   - Exit: sell the whole position when its value is >= +2.5% over cost, <= -6%
//     under cost (drawdown guard; never triggered on the dev window), or after
//     30 bars held, whichever comes first.
//   - Minimum-trade insurance: the guardrail needs >= 8 trades. If by scored bar
//     40 fewer than 8 fills have happened and nothing is held, buy the two symbols
//     with the best trailing 12-bar return so the entry still qualifies; the same
//     exit rules then apply. (Never triggered on the dev window: 16-26 trades per
//     72-bar sub-window.)
//   - max_slippage_bps is left wide open (10000), like the house baselines: pool
//     depth is in the millions of USDC against ~$2,500 orders, so modelled impact
//     is a couple of bps and a rejected fill would cost more edge than it saves.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line at a time on stdin, exactly
// one reply per batch on stdout. Single file, zero dependencies, node:readline
// only. Deterministic: no clock, no environment, no randomness — the two grading
// executions produce byte-identical action logs.

import { createInterface } from 'node:readline';

// ---- strategy parameters (see header for how they were picked) ----
const DIP_LOOKBACK = 6; // bars
const DIP_DROP = 0.015; // close >1.5% below the close DIP_LOOKBACK bars ago
const TARGET = 0.025; // take profit at +2.5% over cost
const STOP = -0.06; // stop out at -6% under cost
const MAX_HOLD = 30; // bars
const MAX_POSITIONS = 4;
const WEIGHT_BPS = 2450n; // per-buy cap, just under the 2500 bps weight cap
const FALLBACK_BAR = 40; // scored bar by which the trade count is checked
const FALLBACK_MIN_FILLS = 8;
const FALLBACK_LOOKBACK = 12;
const MAX_SLIPPAGE_BPS = 10_000;

// ---- wire shapes (only the fields this bot reads) ----
interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
interface Fill { status: string }
interface Batch { type: 'batch'; seq: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Done { type: 'done'; seq: number; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- state ----
let hello: Hello | null = null;
let warmupBars = 0;
const scales = new Map<string, HelloSymbol>();
/** Latest close per symbol as a float price (USDC per unit), one entry per batch. */
const closes = new Map<string, number[]>();
/** Scored-bar seq at which each held symbol was first seen in the account. */
const heldSince = new Map<string, number>();
let filledTrades = 0;
let orderSeq = 0;

function priceOf(symbol: string, rawClose: string): number {
  const s = scales.get(symbol);
  return s === undefined ? 0 : Number(BigInt(rawClose)) / 10 ** s.price_scale;
}

/** Value of a position at its latest close, in quote units (float; ratios only). */
function positionValue(pos: Position): number {
  const s = scales.get(pos.symbol);
  const hist = closes.get(pos.symbol);
  if (s === undefined || hist === undefined || hist.length === 0 || hello === null) return 0;
  const qty = Number(BigInt(pos.qty)) / 10 ** s.qty_scale;
  return qty * hist[hist.length - 1] * 10 ** hello.capital.quote_scale;
}

function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  const scoredBar = batch.seq - warmupBars;
  const { account } = batch;
  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  for (const symbol of held.keys()) if (!heldSince.has(symbol)) heldSince.set(symbol, scoredBar);
  for (const symbol of [...heldSince.keys()]) if (!held.has(symbol)) heldSince.delete(symbol);
  if (scoredBar < 0) return []; // warm-up: orders would be rejected, just build history

  // Exits first; a bar with any sell sends no buys.
  const sells: Order[] = [];
  for (const pos of account.positions) {
    const cost = Number(BigInt(pos.cost_quote_units));
    const gain = cost > 0 ? positionValue(pos) / cost - 1 : 0;
    const age = scoredBar - (heldSince.get(pos.symbol) ?? scoredBar);
    if (gain >= TARGET || gain <= STOP || age >= MAX_HOLD) {
      sells.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: pos.symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) return sells.slice(0, hello.caps.max_orders_per_bar);

  const room = Math.min(MAX_POSITIONS, hello.caps.max_open_positions) - held.size;
  if (room <= 0) return [];

  // Dip candidates, deepest 6-bar drop first; ties keep universe order (stable sort).
  const candidates: { symbol: string; drop: number }[] = [];
  for (const { symbol } of hello.symbols) {
    if (held.has(symbol)) continue;
    const hist = closes.get(symbol);
    if (hist === undefined || hist.length <= DIP_LOOKBACK) continue;
    const then = hist[hist.length - 1 - DIP_LOOKBACK];
    const now = hist[hist.length - 1];
    if (then > 0 && now > 0 && now / then - 1 < -DIP_DROP) candidates.push({ symbol, drop: now / then - 1 });
  }
  candidates.sort((a, b) => a.drop - b.drop);
  let picks = candidates.slice(0, room).map((c) => c.symbol);

  // Minimum-trade insurance (see header): only when nothing is held, so the
  // fallback buys cannot crowd out dip entries already working.
  if (picks.length === 0 && held.size === 0 && scoredBar >= FALLBACK_BAR && filledTrades < FALLBACK_MIN_FILLS) {
    const ranked: { symbol: string; ret: number }[] = [];
    for (const { symbol } of hello.symbols) {
      const hist = closes.get(symbol);
      if (hist === undefined || hist.length <= FALLBACK_LOOKBACK) continue;
      const then = hist[hist.length - 1 - FALLBACK_LOOKBACK];
      const now = hist[hist.length - 1];
      if (then > 0 && now > 0) ranked.push({ symbol, ret: now / then - 1 });
    }
    ranked.sort((a, b) => b.ret - a.ret);
    picks = ranked.slice(0, Math.min(2, room)).map((r) => r.symbol);
  }
  if (picks.length === 0) return [];

  const cash = BigInt(account.cash_quote_units);
  const equity = BigInt(account.equity_quote_units);
  const even = cash / BigInt(picks.length);
  const byWeight = (WEIGHT_BPS * equity) / 10_000n;
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(hello.fees.min_notional_quote_units) || slice === 0n) return [];
  return picks
    .slice(0, hello.caps.max_orders_per_bar)
    .map((symbol): Order => ({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === 'hello') {
    hello = msg;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of msg.symbols) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    const seen = new Set<string>();
    for (const bar of msg.bars) {
      closes.get(bar.symbol)?.push(priceOf(bar.symbol, bar.c));
      seen.add(bar.symbol);
    }
    // Keep every history aligned to batch count even if a symbol misses a bar.
    for (const [symbol, hist] of closes) {
      if (!seen.has(symbol)) hist.push(hist.length > 0 ? hist[hist.length - 1] : 0);
    }
    for (const fill of msg.fills) if (fill.status === 'filled') filledTrades++;
    const orders = decide(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
lines.close();
process.stdin.destroy();
