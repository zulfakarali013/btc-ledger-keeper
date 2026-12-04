// BTC Ledger entry: diversified keeper with a trailing-stop guard and a confirmed-recovery re-entry.
//
// Strategy (btc-ledger/v1: ETH, SOL and RAY quoted in BTC, 15-minute candles, 0.3% fee per fill,
// orders fill at the next candle's open, score = final BTC x (1 - worst drawdown)):
//   - Enter every asset with 20% of total holdings on its first candle (60% invested, 40% BTC reserve).
//     Diversifying across the three assets smooths the equity curve versus a single-asset bet, and the
//     BTC reserve caps the portfolio drawdown a falling market can inflict before the guards react.
//   - Guard each position with a 5.5% trailing stop from its peak close: sell 100% when a close falls
//     below peak x (1 - 0.055). On the practice window no asset's peak-to-trough fall reaches 5.5%
//     (ETH 1.81%, SOL 3.60%, RAY 4.73%), so the guard stays silent in a healthy uptrend and only acts
//     when a real reversal is under way. Backtests on synthetic downtrend, mirror, crash and choppy
//     transforms of the practice window show the guard lifts the worst case materially versus an
//     unguarded buy-and-hold, while leaving the practice score unchanged.
//   - Re-enter a stopped asset with 20% only on a confirmed recovery: the close has risen at least 3%
//     above the lowest close since the stop AND is above its close 32 candles (8 hours) ago. The longer
//     confirmation was chosen over 12/16/24 in synthetic stress tests: it re-enters less often into a
//     still-falling market (best mirror-scenario score and best mean across all transforms) while
//     still rejoining a genuine V-shaped recovery. This avoids catching a falling knife.
//   - Otherwise hold. Few trades by design: every fill pays 0.3%, and the kit's momentum baseline shows
//     what overtrading costs (440 trades, score 0.62 on the practice window).
//   - No order is sent on an asset's 288th candle: an order decided on the last step never fills.
//
// The bot keeps its own approximate ledger (floats) only to know whether it holds an asset and roughly
// how large total holdings are; every threshold is far wider than the approximation error. Prices are
// read as Numbers from the integer pBTC strings: relative comparisons are exact to float precision.
//
// Protocol: one JSON candle per stdin line, exactly one JSON decision per line on stdout, in lockstep.

const STEP_MS = 15 * 60_000;
const ENTRY_PCT = 20;
const TRAIL = 0.055;
const REENTRY_RISE = 0.03;
const REENTRY_LOOKBACK = 32;
const MAX_CANDLES_PER_ASSET = 288;
const HOLD = { action: "hold" } as const;

interface AssetState {
  count: number;
  qty: number; // approximate units held
  pending: { side: "buy" | "sell"; t: number; spend: number; wasReentry: boolean } | null;
  peak: number | null; // peak close while held
  stopped: boolean; // a trailing stop fired and no re-entry has filled since
  lowSinceStop: number | null;
  closes: number[]; // recent closes, oldest first, capped
}

const assets = new Map<string, AssetState>();
let btc = 1.0; // approximate BTC balance (start: 1 BTC)
const lastClose = new Map<string, number>();

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { count: 0, qty: 0, pending: null, peak: null, stopped: false, lowSinceStop: null, closes: [] };
    assets.set(asset, s);
  }
  return s;
}

function totalHoldings(): number {
  let e = btc;
  for (const [a, s] of assets) {
    const c = lastClose.get(a);
    if (c !== undefined && s.qty > 0) e += s.qty * c;
  }
  return e;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== "object") return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== "string" ||
    !Number.isSafeInteger(t) ||
    typeof open !== "string" ||
    typeof close !== "string" ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const s = stateFor(asset);
  const openN = Number(open);
  const closeN = Number(close);
  if (!(openN > 0) || !(closeN > 0)) return HOLD;
  s.count += 1;

  // Settle the order decided on this asset's previous candle: it filled at this candle's open only
  // when this candle is exactly the next step; otherwise the replay rejected it (no candle, no fill).
  if (s.pending !== null) {
    const p = s.pending;
    if ((t as number) === p.t + STEP_MS) {
      if (p.side === "buy") {
        const qty = (p.spend * 0.997) / openN;
        if (qty > 0 && p.spend <= btc + 1e-12) {
          s.qty += qty;
          btc -= p.spend;
          s.peak = null; // peak tracking restarts from the first close while held
          s.stopped = false;
          s.lowSinceStop = null;
        } else if (p.wasReentry) {
          s.stopped = true; // a re-entry that could not fill leaves the asset stopped, free to retry
        }
      } else {
        // A sell of 100% closes the whole position the replay held at decision time.
        if (s.qty > 0) {
          btc += s.qty * openN * 0.997;
          s.qty = 0;
        }
        s.peak = null;
      }
    } else if (p.wasReentry) {
      s.stopped = true;
    }
    s.pending = null;
  }

  lastClose.set(asset, closeN);
  s.closes.push(closeN);
  if (s.closes.length > 64) s.closes.shift();

  // An order decided on the last candle never fills, so never send one there.
  if (s.count >= MAX_CANDLES_PER_ASSET) return HOLD;

  const e = totalHoldings();
  const heldValue = s.qty * closeN;
  const held = heldValue > 0.002 * e;

  if (held) {
    s.peak = s.peak === null ? closeN : Math.max(s.peak, closeN);
    if (closeN < s.peak * (1 - TRAIL)) {
      s.pending = { side: "sell", t: t as number, spend: 0, wasReentry: false };
      s.stopped = true;
      s.lowSinceStop = closeN;
      return { action: "sell", pct: 100 };
    }
    return HOLD;
  }

  if (s.stopped) {
    // Track the post-stop low and wait for a confirmed recovery before re-entering.
    s.lowSinceStop = s.lowSinceStop === null ? closeN : Math.min(s.lowSinceStop, closeN);
    const n = s.closes.length;
    const past = n > REENTRY_LOOKBACK ? s.closes[n - 1 - REENTRY_LOOKBACK] : null;
    if (
      past !== null &&
      closeN >= s.lowSinceStop * (1 + REENTRY_RISE) &&
      closeN > past
    ) {
      s.pending = { side: "buy", t: t as number, spend: (e * ENTRY_PCT) / 100, wasReentry: true };
      return { action: "buy", pct: ENTRY_PCT };
    }
    return HOLD;
  }

  // Not held and not stopped: the initial entry (also the retry if an entry order was rejected).
  s.pending = { side: "buy", t: t as number, spend: (e * ENTRY_PCT) / 100, wasReentry: false };
  return { action: "buy", pct: ENTRY_PCT };
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
