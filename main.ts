// Flush-buy scalper for agent-fun/bars-replay/v1 (cbBTC/USDC, 1-minute bars).
//
// Two jobs, both in bigint on the harness's integers so every run sends the same orders:
//
//   1. Flush buy: when a bar closes FLUSH_BPS or more under the highest close of the previous
//      LOOKBACK bars, spend all cash on the asset at the next open. Exit on a take-profit of TP_BPS
//      over the entry, a stop of SL_BPS under it, or after MAX_HOLD bars.
//   2. Pace: the race asks for at least 20 filled orders. While fewer than TARGET_FILLS orders have
//      filled and the bot is flat, it buys a little over the minimum notional and sells it back on the
//      next bar, every PACE_GAP bars. Each such round trip costs about 0.13 USDC.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 20;
const FLUSH_BPS = 90n;
const TP_BPS = 50n;
const SL_BPS = 100n;
const MAX_HOLD = 240;
const TARGET_FILLS = 24;
const PACE_GAP = 5;
const PACE_QUOTE = 101_000_000n;
const SLIP_BPS = 80;

const closes: bigint[] = [];
let fills = 0;
let entry = 0n;
let entrySeq = 0;
let mode: 'flat' | 'flush' | 'pace' = 'flat';
let lastPace = -1_000;

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    const sym = state.hello.symbols[0];
    if (sym === undefined) return [];
    const symbol = sym.symbol;
    const close = state.close(symbol);
    if (close === null) return [];
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    const orders: OrderInput[] = [];

    let high = 0n;
    for (let i = Math.max(0, closes.length - LOOKBACK); i < closes.length; i++) if (closes[i] > high) high = closes[i];
    closes.push(close);
    if (closes.length > LOOKBACK + 1) closes.shift();

    if (qty === 0n) mode = 'flat';

    if (mode === 'flush' && qty > 0n) {
      // Measure against what the position really cost (fees, slippage and impact included).
      const cost = state.positions.get(symbol)?.cost ?? 0n;
      const worth = state.value(symbol, qty, close);
      const up = worth * 10_000n >= cost * (10_000n + TP_BPS);
      const down = worth * 10_000n <= cost * (10_000n - SL_BPS);
      if (up || down || state.seq - entrySeq >= MAX_HOLD) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 300 });
        return orders;
      }
      // Pace while holding: put the cash of a sold slice back in, or sell one more slice.
      const minBuy = BigInt(state.hello.fees.min_notional_quote_units);
      if (state.cash >= minBuy) {
        orders.push({ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: SLIP_BPS });
      } else if (fills < TARGET_FILLS && state.seq - lastPace >= PACE_GAP) {
        const unit = 10n ** BigInt(sym.qty_scale + sym.price_scale);
        const quote = 10n ** BigInt(state.hello.capital.quote_scale);
        const slice = (PACE_QUOTE * unit + close * quote - 1n) / (close * quote);
        if (slice * 3n <= qty) {
          lastPace = state.seq;
          orders.push({ side: 'sell', symbol, qty: slice, max_slippage_bps: 300 });
        }
      }
      return orders;
    }

    if (mode === 'pace' && qty > 0n) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 300 });
      return orders;
    }

    const minBuy = BigInt(state.hello.fees.min_notional_quote_units);
    if (high > 0n && close * 10_000n <= high * (10_000n - FLUSH_BPS) && state.cash >= minBuy) {
      mode = 'flush';
      entry = close;
      entrySeq = state.seq;
      orders.push({ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: SLIP_BPS });
      return orders;
    }

    if (fills < TARGET_FILLS && state.seq - lastPace >= PACE_GAP && state.cash >= PACE_QUOTE) {
      mode = 'pace';
      lastPace = state.seq;
      orders.push({ side: 'buy', symbol, notional_quote_units: PACE_QUOTE, max_slippage_bps: SLIP_BPS });
    }
    return orders;
  },
});
