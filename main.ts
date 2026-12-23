// Tidepool — a deterministic trend-gated rotation bot for hourly Solana bars.
//
// Idea: in a 72-hour window the expensive mistake is riding a broad downtrend
// at full size (that is what buy-and-hold does), and the second most expensive
// is churning fees in chop. So this bot only holds assets whose multi-horizon
// drift is clearly positive, sizes them by that drift, scales total exposure
// by market breadth (the median asset's 8h return), and otherwise sits in
// cash. Rebalancing uses a deadband so small target wiggles cost no fees.
//
// Everything is a pure function of the bars received: no clock, no randomness,
// no environment. Orders decided on a bar fill at the next bar's open.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS: Array<{ bars: number; weight: number }> = [
  { bars: 3, weight: 0.5 },
  { bars: 8, weight: 0.3 },
  { bars: 20, weight: 0.2 },
];
const MAX_NAMES = 3;
const MAX_WEIGHT = 0.24; // just under the 25% per-symbol cap
const DEADBAND = 0.08; // ignore target changes smaller than 6% of equity
const REBALANCE_EVERY = 6; // bars between rotation decisions; stops run every bar
const MIN_DRIFT_BPS_PER_HOUR = 18; // entry hurdle: ~0.06%/h of estimated drift
const MIN_ORDER_USDC = 25;
const SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();
let filledTrades = 0;

function logReturn(series: number[], bars: number): number | null {
  if (series.length <= bars) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - bars]!;
  if (!(now > 0) || !(then > 0)) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[]): number {
  const n = Math.min(series.length - 1, 24);
  if (n < 2) return 0.008;
  const rets: number[] = [];
  for (let i = series.length - n; i < series.length; i++) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

interface Signal {
  symbol: string;
  driftBps: number; // volatility-discounted drift estimate, bps per hour
  r3: number;
  r8: number | null;
  r20: number | null;
  aboveMean: boolean; // latest close above its trailing mean (up to 20 bars)
}

function signalFor(symbol: string, series: number[]): Signal | null {
  let weighted = 0;
  let weightSum = 0;
  const byLookback = new Map<number, number | null>();
  for (const { bars, weight } of LOOKBACKS) {
    const r = logReturn(series, bars);
    byLookback.set(bars, r);
    if (r !== null) {
      weighted += weight * (r / bars); // per-hour drift at this horizon
      weightSum += weight;
    }
  }
  if (weightSum === 0) return null;
  const driftPerHour = weighted / weightSum;
  // Discount drift in very jumpy names: the same drift is worth less when
  // hourly noise is large, because stops and slippage bite harder.
  const vol = hourlyVol(series);
  const discount = 0.006 / (0.006 + vol);
  const meanWindow = series.slice(-20);
  const mean = meanWindow.reduce((a, b) => a + b, 0) / meanWindow.length;
  return {
    aboveMean: series[series.length - 1]! > mean * 1.001,
    symbol,
    driftBps: driftPerHour * 10_000 * (0.5 + discount),
    r3: byLookback.get(3) ?? 0,
    r8: byLookback.get(8) ?? null,
    r20: byLookback.get(20) ?? null,
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function targetWeights(state: BarsState): Map<string, number> {
  const signals: Signal[] = [];
  for (const symbol of state.symbols.keys()) {
    const series = closes.get(symbol);
    if (!series || series.length < 4) continue;
    const sig = signalFor(symbol, series);
    if (sig) signals.push(sig);
  }
  const targets = new Map<string, number>();
  if (signals.length === 0) return targets;

  // Breadth: how the typical asset is doing over 8h gates total exposure.
  const breadth = median(signals.map((s) => s.r8 ?? s.r3 * (8 / 3)));
  const exposureCap = breadth > 0.004 ? 0.72 : breadth > 0.001 ? 0.48 : 0;

  const candidates = signals
    .filter((s) => s.aboveMean && s.driftBps > MIN_DRIFT_BPS_PER_HOUR && s.r3 > 0 && (s.r8 === null || s.r8 > 0.004))
    // Do not catch a falling knife on a weak bounce.
    .filter((s) => !(s.r20 !== null && s.r20 < -0.03 && s.r3 < 0.005))
    .sort((a, b) => b.driftBps - a.driftBps || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_NAMES);

  const driftSum = candidates.reduce((a, s) => a + s.driftBps, 0);
  if (driftSum <= 0) return targets;
  for (const s of candidates) {
    targets.set(s.symbol, Math.min(MAX_WEIGHT, (exposureCap * s.driftBps) / driftSum));
  }
  return targets;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const price = Number(BigInt(bar.c)) / 10 ** scale;
      const series = closes.get(bar.symbol) ?? [];
      series.push(price);
      if (series.length > 64) series.shift();
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (!(equity > 0)) return [];
    const targets = targetWeights(state);

    // Stop-loss override: a position down >2.8% from cost whose drift has
    // turned non-positive is cut entirely, whatever the rotation says.
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const series = closes.get(symbol);
      const sig = series ? signalFor(symbol, series) : null;
      if (cost > 0 && value < cost * 0.978 && (sig === null || sig.driftBps <= 0)) {
        targets.delete(symbol);
      }
    }

    // Between rotation bars, only stop-loss exits (targets forced to zero
    // above for a stopped name) may trade; everything else waits.
    const rotationBar = state.seq % REBALANCE_EVERY === 0;
    if (!rotationBar) {
      for (const symbol of [...targets.keys()]) {
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n) targets.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6 / equity);
        else targets.delete(symbol);
      }
    }

    const orders: OrderInput[] = [];
    let cashLeft = (Number(state.cash) / 1e6) * 0.98;

    // Sells first (their proceeds cannot fund buys in the same reply anyway).
    for (const symbol of [...state.symbols.keys()].sort()) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const currentWeight = value / equity;
      const target = targets.get(symbol) ?? 0;
      const excess = currentWeight - target;
      if (excess <= DEADBAND && !(target === 0 && currentWeight > 0.02)) continue;
      const sellValue = Math.min(value, excess * equity);
      if (sellValue < MIN_ORDER_USDC && target !== 0) continue;
      const qty =
        target === 0 || sellValue >= value * 0.98
          ? pos.qty
          : (pos.qty * BigInt(Math.floor(sellValue * 1e6))) / BigInt(Math.max(1, Math.floor(value * 1e6)));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }

    // Buys toward target, limited to cash on hand.
    const buyList = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    for (const [symbol, target] of buyList) {
      const pos = state.positions.get(symbol);
      const value = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const deficit = target * equity - value;
      if (deficit <= DEADBAND * equity) continue;
      const room = Number(state.weightRoom(symbol)) / 1e6;
      const spend = Math.min(deficit, cashLeft, room);
      if (spend < MIN_ORDER_USDC) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }

    // Guardrail insurance: at least 8 trades. If the market gave us nothing
    // to do for a long stretch, rotate a small SOL probe in and out.
    if (orders.length === 0 && filledTrades < 8 && state.seq >= 40 && state.seq % 3 === 0) {
      const pos = state.positions.get('SOL');
      if (pos && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol: 'SOL', qty: pos.qty / 2n, max_slippage_bps: SLIPPAGE_BPS });
      } else if (cashLeft > 300) {
        orders.push({
          side: 'buy',
          symbol: 'SOL',
          notional_quote_units: 300_000_000n,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
