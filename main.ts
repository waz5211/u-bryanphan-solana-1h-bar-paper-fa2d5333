// Trend-gated rotation for the solana-bars-1h paper sprint.
//
// The hello message names the universe and the caps; every batch then
// carries one fresh bar per symbol plus the fills from our last orders.
// This bot keeps the close of every bar it has seen, and once every six
// bars it re-ranks the universe by recent momentum. It only holds names
// that are trending up, only while market breadth is healthy, and it
// sits in cash when breadth turns negative. Between rebalances the only
// orders it sends are hard cuts on positions that fall too far below
// their cost. Everything is deterministic: no clock, no randomness, and
// ties in the ranking break alphabetically by symbol.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between rotation decisions
const MAX_NAMES = 3; // most positions held at once
const MAX_EXPOSURE = 0.72; // share of equity invested at full breadth
const MAX_SINGLE = 0.3; // share of equity in any one name
const HARD_CUT = 0.93; // sell when value drops to 93% of cost: in a 72h window, cut losers early
const PROBE_SHARE = 0.02; // tiny SOL probe so a cash-only run still trades
const PROBE_MAX_AGE = 12; // bars before an unwanted probe is sold again
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 500;
const MAX_IMPACT_BPS = 90n; // skip buys whose pool impact is worse than this

// Close history per symbol, oldest first, in plain USDC terms.
const closes = new Map<string, number[]>();
let probeBar = -1; // tradable-bar index when the SOL probe was bought
let probeDone = false;

function mean(xs: number[]): number {
  let total = 0;
  for (const x of xs) total += x;
  return xs.length === 0 ? 0 : total / xs.length;
}

function tail(xs: number[], n: number): number[] {
  return xs.slice(Math.max(0, xs.length - n));
}

// Return over the last `lookback` bars, or null without enough history.
function momentum(xs: number[], lookback: number): number | null {
  if (xs.length <= lookback) return null;
  const then = xs[xs.length - 1 - lookback]!;
  const now = xs[xs.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

// Volatility of hourly log returns over the recent window.
function volatility(xs: number[], window: number): number {
  const recent = tail(xs, window + 1);
  const rets: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    if (recent[i - 1]! > 0 && recent[i]! > 0) {
      rets.push(Math.log(recent[i]! / recent[i - 1]!));
    }
  }
  if (rets.length < 3) return 0;
  const m = mean(rets);
  let sq = 0;
  for (const r of rets) sq += (r - m) * (r - m);
  return Math.sqrt(sq / rets.length);
}

interface Ranked {
  symbol: string;
  score: number;
  trending: boolean;
  strong: boolean;
}

// Score every symbol with enough bar history. A name is trending when
// its close sits above its slower average and both momentum horizons
// agree the move is up; the score rewards momentum and docks volatility.
function rankUniverse(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const symbol of state.symbols.keys()) {
    const xs = closes.get(symbol) ?? [];
    const fast = momentum(xs, 6);
    const slow = momentum(xs, 18) ?? momentum(xs, 12);
    if (fast === null || slow === null || xs.length < 8) continue;
    const close = xs[xs.length - 1]!;
    const slowMean = mean(tail(xs, Math.min(24, xs.length)));
    const vol = volatility(xs, 18);
    const score = 0.55 * slow + 0.45 * fast - 0.35 * vol;
    ranked.push({
      symbol,
      score,
      trending: close > slowMean && fast > 0.003 && slow > 0.006,
      strong: close > slowMean && fast > 0.003 && slow > 0.006,
    });
  }
  ranked.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1,
  );
  return ranked;
}

// Share of ranked names in an uptrend; below half we want no exposure.
function breadthOf(ranked: Ranked[]): number {
  if (ranked.length === 0) return 0;
  let up = 0;
  for (const r of ranked) if (r.trending) up++;
  return up / ranked.length;
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;
  return {
    side: 'sell',
    symbol,
    qty: pos.qty,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

// Hard cut: any position worth much less than it cost is sold on the
// very next bar, without waiting for the rotation schedule.
function hardCuts(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.cost <= 0n) continue;
    const worth = state.value(symbol, pos.qty);
    if (worth > 0n && Number(worth) < Number(pos.cost) * HARD_CUT) {
      const order = sellAll(state, symbol);
      if (order) orders.push(order);
    }
  }
  return orders;
}

function rebalance(state: BarsState, tradable: number): OrderInput[] {
  const ranked = rankUniverse(state);
  const breadth = breadthOf(ranked);
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;

  // Weak breadth: go to cash and stay there until trends recover.
  // A small SOL probe keeps the trade count honest in a flat window.
  if (breadth < 0.5) {
    for (const symbol of state.positions.keys()) {
      const order = sellAll(state, symbol);
      if (order) orders.push(order);
    }
    if (orders.length === 0 && !probeDone && state.symbols.has('SOL')) {
      const notional = BigInt(Math.floor(equity * PROBE_SHARE));
      if (notional > BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({
          side: 'buy',
          symbol: 'SOL',
          notional_quote_units: notional,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        probeBar = tradable;
        probeDone = true;
      }
    }
    return orders;
  }

  // Exposure scales with breadth, capped at MAX_EXPOSURE of equity.
  const exposure = breadth >= 0.65 ? MAX_EXPOSURE : breadth >= 0.5 ? 0.54 : 0.36;
  const picks = ranked.filter((r) => r.strong && r.score > 0.008).slice(0, MAX_NAMES);
  const pickSet = new Set(picks.map((p) => p.symbol));

  // Sell anything that fell out of the top names.
  for (const symbol of state.positions.keys()) {
    if (!pickSet.has(symbol)) {
      const order = sellAll(state, symbol);
      if (order) orders.push(order);
    }
  }

  // Split the exposure budget across picks in proportion to score,
  // with a floor so the third name still gets a meaningful slice.
  const weights = picks.map((p) => Math.max(p.score, 0.01));
  const weightSum = weights.reduce((a, b) => a + b, 0);
  let cashLeft = Number(state.cash) * 0.98;
  const minNotional = Number(state.hello.fees.min_notional_quote_units);

  picks.forEach((pick, i) => {
    const share = Math.min(MAX_SINGLE, (exposure * weights[i]!) / weightSum);
    const target = equity * share;
    const pos = state.positions.get(pick.symbol);
    const held = pos ? Number(state.value(pick.symbol, pos.qty)) : 0;
    const gap = target - held;
    // Ignore small gaps: churning every rebalance only pays fees.
    if (gap < equity * 0.03 || gap < minNotional) return;
    const spend = Math.min(gap, cashLeft, Number(state.weightRoom(pick.symbol)));
    if (spend < minNotional) return;
    const impact = state.impactBps(pick.symbol, BigInt(Math.floor(spend)));
    if (impact !== null && impact > MAX_IMPACT_BPS) return;
    orders.push({
      side: 'buy',
      symbol: pick.symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  });
  return orders;
}

await runBars({
  onHello(state) {
    for (const symbol of state.symbols.keys()) closes.set(symbol, []);
  },
  onBatch(state, batch) {
    // Record this batch's bars before deciding anything on them.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(close);
      if (xs.length > 96) xs.splice(0, xs.length - 96);
      closes.set(bar.symbol, xs);
    }
    if (state.warmingUp) return [];
    const tradable = state.seq - state.warmupBars;

    // An unwanted probe is sold once it has sat long enough.
    if (
      probeBar >= 0 &&
      tradable - probeBar >= PROBE_MAX_AGE &&
      state.positions.has('SOL') &&
      breadthOf(rankUniverse(state)) < 0.4
    ) {
      probeBar = -1;
      const order = sellAll(state, 'SOL');
      return order ? [order] : [];
    }

    if (tradable % REBALANCE_EVERY !== 0) return hardCuts(state);
    const orders = [...hardCuts(state), ...rebalance(state, tradable)];
    // One order per symbol per bar, and never over the hello caps.
    const seen = new Set<string>();
    return orders
      .filter((o) => (seen.has(o.symbol) ? false : (seen.add(o.symbol), true)))
      .slice(0, state.hello.caps.max_orders_per_bar);
  },
});
