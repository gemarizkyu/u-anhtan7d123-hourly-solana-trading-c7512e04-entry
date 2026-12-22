// Hourly Solana paper-trading bot for the make.fun bars-replay/v1 harness.
// Protocol: the harness sends hello, then one batch per hourly bar, then done.
// This bot answers every batch with exactly one reply echoing its seq, and
// the orders in that reply fill at the next bar open. No network, no clock,
// no randomness: the same bars always produce the same orders.
import { createInterface } from "node:readline";

type SymbolInfo = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const closes = new Map<string, number[]>();
const scales = new Map<string, SymbolInfo>();
const peaks = new Map<string, number>();
let quoteScale = 6;
let maxWeightBps = 2500;
let maxOrders = 16;
let warmupBars = 0;
let batchCount = 0;
let peakEquity = 0;
let lastRebalance = -100;

function scaled(raw: string, scale: number): number {
  return Number(raw) / 10 ** scale;
}

function ema(values: number[], span: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (span + 1);
  let out = values[0];
  for (const value of values.slice(1)) out += k * (value - out);
  return out;
}

function ret(values: number[], barsBack: number): number {
  if (values.length <= barsBack) return 0;
  const then = values[values.length - 1 - barsBack];
  if (then <= 0) return 0;
  return values[values.length - 1] / then - 1;
}

function hourlyVol(values: number[]): number {
  const tail = values.slice(-25);
  if (tail.length < 6) return 0.01;
  const steps: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0 && tail[i] > 0) steps.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (steps.length === 0) return 0.01;
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const variance = steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length;
  return Math.max(0.002, Math.sqrt(variance));
}

type Signal = {
  symbol: string;
  price: number;
  score: number;
  ret6: number;
  ret12: number;
  aboveTrend: boolean;
};

function signalFor(symbol: string): Signal | null {
  const values = closes.get(symbol) ?? [];
  if (values.length < 14) return null;
  const price = values[values.length - 1];
  const r6 = ret(values, 6);
  const r12 = ret(values, 12);
  const r24 = ret(values, Math.min(24, values.length - 1));
  const trend = ema(values, 24);
  const fast = ema(values, 8);
  const vol = hourlyVol(values);
  // Risk-adjusted momentum: recent strength counts most, a fast-over-slow
  // trend adds a small bonus, and jumpy names are penalised through vol.
  const momentum = 0.45 * r6 + 0.35 * r12 + 0.2 * r24;
  const trendBonus = trend > 0 ? 0.25 * (fast / trend - 1) : 0;
  const score = (momentum + trendBonus) / (vol * Math.sqrt(12) + 0.015);
  return { symbol, price, score, ret6: r6, ret12: r12, aboveTrend: price > trend };
}

function decide(account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string }): Order[] {
  const equity = scaled(account.equity_quote_units, quoteScale);
  const cash = scaled(account.cash_quote_units, quoteScale);
  if (equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, { qtyRaw: string; value: number }>();
  for (const position of account.positions) {
    const info = scales.get(position.symbol);
    const history = closes.get(position.symbol) ?? [];
    if (!info || history.length === 0) continue;
    const qty = scaled(position.qty, info.qty_scale);
    if (qty <= 0) continue;
    const price = history[history.length - 1];
    held.set(position.symbol, { qtyRaw: position.qty, value: qty * price });
    peaks.set(position.symbol, Math.max(peaks.get(position.symbol) ?? price, price));
  }
  for (const symbol of [...peaks.keys()]) {
    if (!held.has(symbol)) peaks.delete(symbol);
  }

  const signals = [...scales.keys()]
    .map(signalFor)
    .filter((s): s is Signal => s !== null)
    .sort((a, b) => b.score - a.score);
  if (signals.length === 0) return [];

  // Breadth sets total exposure: lean in when most names trend up, keep
  // mostly cash when they do not, so a falling window hurts less than
  // buy-and-hold while a rising one is still captured.
  const healthy = signals.filter((s) => s.ret12 > 0 && s.aboveTrend).length;
  const breadth = healthy / signals.length;
  let exposure = breadth >= 0.55 ? 0.92 : breadth >= 0.4 ? 0.68 : breadth >= 0.25 ? 0.42 : 0.18;
  if (drawdown > 0.1) exposure *= 0.45;
  else if (drawdown > 0.06) exposure *= 0.7;

  const maxWeight = Math.min(0.25, maxWeightBps / 10000);
  const picks = signals.filter((s) => s.score > 0).slice(0, 4);
  const target = new Map<string, number>();
  if (picks.length > 0) {
    const weights = picks.map((s) => Math.exp(Math.max(-1.5, Math.min(1.5, s.score))));
    const total = weights.reduce((a, b) => a + b, 0);
    picks.forEach((s, i) => {
      target.set(s.symbol, Math.min(maxWeight, (exposure * weights[i]) / total));
    });
  }

  const scheduled = batchCount - lastRebalance >= 6;
  const orders: Order[] = [];
  let orderSeq = 0;
  const nextId = (side: string, symbol: string) => `${side}-${batchCount}-${orderSeq++}-${symbol}`.slice(0, 64);

  // Exits first, every bar: trailing stop, broken short-term momentum, or a
  // name that fell out of the pick list at a scheduled rebalance.
  for (const [symbol, position] of held) {
    const signal = signals.find((s) => s.symbol === symbol);
    const history = closes.get(symbol) ?? [];
    const price = history[history.length - 1] ?? 0;
    const peak = peaks.get(symbol) ?? price;
    const trailingStop = peak > 0 && price < peak * 0.93;
    const momentumBreak = signal !== undefined && signal.ret6 < -0.045 && signal.score < 0;
    const rotatedOut = scheduled && !target.has(symbol);
    if (trailingStop || momentumBreak || rotatedOut) {
      orders.push({ side: "sell", client_id: nextId("sell", symbol), symbol, qty: position.qtyRaw, max_slippage_bps: 600 });
      held.delete(symbol);
    }
  }

  if (!scheduled) return orders.slice(0, maxOrders);
  lastRebalance = batchCount;

  // Trim overweight survivors, then top up picks that are far below target.
  // The 4%-of-equity dead band keeps fees (10 bps plus slippage and pool
  // impact) from eating the edge on tiny hourly wiggles.
  let spendable = cash;
  for (const [symbol, position] of held) {
    const want = (target.get(symbol) ?? 0) * equity;
    const excess = position.value - want;
    if (excess > 0.04 * equity && position.value > 0) {
      const info = scales.get(symbol)!;
      const qtyRaw = BigInt(position.qtyRaw);
      const sellQty = (qtyRaw * BigInt(Math.floor((excess / position.value) * 10000))) / 10000n;
      if (sellQty > 0n) {
        orders.push({ side: "sell", client_id: nextId("trim", symbol), symbol, qty: sellQty.toString(), max_slippage_bps: 600 });
        spendable += excess;
        void info;
      }
    }
  }
  for (const signal of picks) {
    if (orders.length >= maxOrders) break;
    const want = (target.get(signal.symbol) ?? 0) * equity;
    const have = held.get(signal.symbol)?.value ?? 0;
    const shortfall = want - have;
    if (shortfall <= 0.04 * equity) continue;
    const notional = Math.min(shortfall, spendable * 0.98);
    if (notional < 25) continue;
    const units = BigInt(Math.floor(notional * 10 ** quoteScale));
    if (units <= 0n) continue;
    orders.push({
      side: "buy",
      client_id: nextId("buy", signal.symbol),
      symbol: signal.symbol,
      notional_quote_units: units.toString(),
      max_slippage_bps: 600,
    });
    spendable -= notional;
  }
  return orders.slice(0, maxOrders);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let message: any;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message.type === "hello") {
    quoteScale = message.capital?.quote_scale ?? 6;
    maxWeightBps = message.caps?.max_weight_bps ?? 2500;
    maxOrders = message.caps?.max_orders_per_bar ?? 16;
    warmupBars = message.warmup_bars ?? 0;
    for (const info of message.symbols ?? []) scales.set(info.symbol, info);
    return;
  }
  if (message.type === "batch") {
    batchCount += 1;
    for (const bar of (message.bars ?? []) as Bar[]) {
      const info = scales.get(bar.symbol);
      if (!info) continue;
      const history = closes.get(bar.symbol) ?? [];
      history.push(scaled(bar.c, info.price_scale));
      if (history.length > 240) history.splice(0, history.length - 240);
      closes.set(bar.symbol, history);
    }
    const orders = batchCount <= warmupBars ? [] : decide(message.account);
    process.stdout.write(JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n");
    return;
  }
  // done: nothing to answer; the harness flattens and scores the account.
});

