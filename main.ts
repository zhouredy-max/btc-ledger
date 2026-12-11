// BTC Ledger bot: slow-trend rotation with a drawdown guard.
//
// One decision per candle line, for that line's asset only. The bot reads
// 15-minute candles quoted in BTC (ETH, SOL, RAY) from stdin and answers each
// line before the next is sent. It holds at most one position at a time and
// otherwise sits in BTC.
//
// Design (see STRATEGY.md for the evidence behind each number):
//   - Enter only a confirmed multi-hour uptrend: the 32-candle (8h) return
//     above +1% AND the 8-candle (2h) return positive, on the strongest such
//     asset. Single-candle momentum is noise (it mean-reverts on this data),
//     so one up candle never triggers a trade.
//   - Buy 60% of total holdings. A 0.3% fee per trade is the same size as
//     one candle of volatility, so the bot trades rarely and holds for hours.
//   - Exit on: the 32-candle trend turning negative, a 2% trailing stop
//     below the highest close since entry, a stronger asset taking over
//     (rotation), or the whole portfolio falling 2% below its peak (guard).
//   - The bot mirrors the replay ledger exactly in BigInt (balances, fills
//     at the next candle's open, 0.3% fee), so it always knows what it can
//     afford and never sends an order the replay must reject.
//   - No fitted prices, no times, no randomness: every decision is a pure
//     function of past closes, so the two grading runs agree and the bot
//     behaves the same on any 72-hour window, not just the practice one.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close, ms>,"open":"…","high":"…","low":"…",
//     "close":"…","volume":"0"}; prices are decimal integer strings in pBTC
//     per whole unit; volume is always "0". One line per asset per step, in
//     the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} |
//     {"action":"sell","pct":N} (N a whole number 20 to 100).
//   - Read lines until end of input, then exit. Lines are split on "\n"
//     alone; every line read is answered, an empty one or one it cannot read
//     with a hold.

const STEP_MS = 15 * 60_000;
const LOOK_LONG = 32; // 8h, the trend lookback
const LOOK_SHORT = 8; // 2h, the confirmation lookback
const BUY_PCT = 60; // percent of total holdings per entry
const SELL_PCT = 100; // exits always close the whole position
const MIN_PCT = 20; // the rules' minimum trade size
const COOLDOWN_MS = 4 * STEP_MS; // wait 1h after a sell before re-entering
const GUARD_COOLDOWN_MS = 8 * STEP_MS; // wait 2h after a guard exit
const NO_ENTRY_AFTER_LINES = 280; // stop entering near the end (288 steps)
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const UNIT = 1000000000000n; // 1e12: pBTC per BTC, and 1e-12 units per qty
const HOLD = { action: 'hold' } as const;

/** One asset's view: closes, position, pending order, entry price, cooldowns. */
interface AssetState {
  closes: bigint[]; // last LOOK_LONG + 1 closes, oldest first
  qty: bigint; // position, in 1e-12 units
  pending: {
    side: 'buy' | 'sell';
    pct: number;
    e: bigint; // total holdings at decision time
    closeAtDecision: bigint;
    t: number;
  } | null;
  highClose: bigint; // highest close since entry (0 when flat); the stop trails this
  noBuyBefore: number; // ms timestamp
  lines: number; // lines seen for this asset
}

const assets = new Map<string, AssetState>();
let balance = 1000000000000n; // pBTC, starts at 1 BTC
let peak = 1000000000000n; // highest total holdings seen
let guardUntil = 0; // ms timestamp; no entries before this

function getAsset(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = { closes: [], qty: 0n, pending: null, highClose: 0n, noBuyBefore: 0, lines: 0 };
    assets.set(name, s);
  }
  return s;
}

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / UNIT;
}

function latestClose(s: AssetState): bigint {
  return s.closes.length > 0 ? s.closes[s.closes.length - 1] : 0n;
}

function totalHoldings(): bigint {
  let e = balance;
  for (const s of assets.values()) {
    if (s.qty > 0n) e += valueOf(s.qty, latestClose(s));
  }
  return e;
}

function anyPending(): boolean {
  for (const s of assets.values()) {
    if (s.pending !== null) return true;
  }
  return false;
}

function anyHeld(): boolean {
  for (const s of assets.values()) {
    if (s.qty > 0n) return true;
  }
  return false;
}

/**
 * Settle this asset's pending order against this line: an order decided on
 * the asset's previous line fills at this candle's open only when this is
 * the very next step. A later line means the order was rejected (no candle
 * at the next step); an earlier one cannot happen (lines arrive in order).
 */
function processFill(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const spend = (p.e * BigInt(p.pct)) / 100n;
      const afterFee = (spend * FEE_NUM) / FEE_DEN;
      const qty = (afterFee * UNIT) / open;
      if (qty > 0n && spend <= balance) {
        balance -= spend;
        s.qty += qty;
        s.highClose = open; // the stop starts at the fill price and trails up
      }
      // else rejected at the fill: nothing changes.
    } else {
      const worth = (p.e * BigInt(p.pct)) / 100n; // pBTC of holdings to sell
      let amount = (worth * UNIT) / p.closeAtDecision;
      if (amount > s.qty) amount = s.qty;
      if (amount > 0n && s.qty > 0n) {
        const proceeds = (valueOf(amount, open) * FEE_NUM) / FEE_DEN;
        balance += proceeds;
        s.qty -= amount;
        if (s.qty === 0n) s.highClose = 0n;
      }
      // else rejected: nothing changes.
    }
    s.pending = null;
  } else if (t > p.t + STEP_MS) {
    s.pending = null; // missed the fill window: rejected
  }
}

/** The 32-candle log-free return as a fraction num/den, or null without history. */
function rLong(s: AssetState): { num: bigint; den: bigint } | null {
  if (s.closes.length < LOOK_LONG + 1) return null;
  const c = s.closes[s.closes.length - 1];
  const c32 = s.closes[s.closes.length - 1 - LOOK_LONG];
  return { num: c - c32, den: c32 };
}

/** Trend is on: 32-candle return above +1% and 8-candle return positive. */
function trendOn(s: AssetState): boolean {
  const r = rLong(s);
  if (r === null) return false;
  if (r.num * 100n <= r.den * 1n) return false; // r32 <= +1%
  if (s.closes.length < LOOK_SHORT + 1) return false;
  const c = s.closes[s.closes.length - 1];
  const c8 = s.closes[s.closes.length - 1 - LOOK_SHORT];
  return c > c8;
}

/** Is rLong(a) - rLong(b) greater than num/den? All integer math. */
function rLongGreaterBy(a: AssetState, b: AssetState, num: bigint, den: bigint): boolean {
  const ra = rLong(a);
  const rb = rLong(b);
  if (ra === null || rb === null) return false;
  const ca = ra.num + ra.den; // close of a
  const ca32 = ra.den;
  const cb = rb.num + rb.den; // close of b
  const cb32 = rb.den;
  const diff = ca * cb32 - cb * ca32;
  const base = ca32 * cb32;
  return diff * den > base * num;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line, an empty line is a line, and a last line with no
 * newline is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/** The decision for one candle line. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    asset === 'BTC' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const s = getAsset(asset);
  s.lines += 1;
  const o = BigInt(open);
  const k = BigInt(close);
  processFill(s, t as number, o);
  s.closes.push(k);
  if (s.closes.length > LOOK_LONG + 1) s.closes.shift();
  if (s.qty > 0n && k > s.highClose) s.highClose = k; // the stop trails the winner up

  const e = totalHoldings();
  if (e > peak) peak = e;
  const inGuard = (t as number) < guardUntil;

  // Portfolio drawdown guard: down more than 2% from the peak, exit.
  if (!inGuard && e * 100n < peak * 98n && s.qty > 0n && s.pending === null) {
    s.pending = { side: 'sell', pct: SELL_PCT, e, closeAtDecision: k, t: t as number };
    s.noBuyBefore = (t as number) + GUARD_COOLDOWN_MS;
    guardUntil = (t as number) + GUARD_COOLDOWN_MS;
    return { action: 'sell', pct: SELL_PCT };
  }
  if (s.pending !== null) return HOLD; // wait for the fill

  if (s.qty > 0n) {
    // Holding this asset: exits.
    // 1. Trailing stop: 2% below the highest close since entry. A winner
    // that runs up and then gives back 2% from its peak is banked here
    // instead of round-tripping to entry -2%.
    if (k * 100n < s.highClose * 98n) {
      s.pending = { side: 'sell', pct: SELL_PCT, e, closeAtDecision: k, t: t as number };
      s.noBuyBefore = (t as number) + COOLDOWN_MS;
      return { action: 'sell', pct: SELL_PCT };
    }
    // 2. Trend reversed: 32-candle return turned negative.
    const r = rLong(s);
    if (r !== null && r.num < 0n) {
      s.pending = { side: 'sell', pct: SELL_PCT, e, closeAtDecision: k, t: t as number };
      s.noBuyBefore = (t as number) + COOLDOWN_MS;
      return { action: 'sell', pct: SELL_PCT };
    }
    // 3. Rotation: another asset's trend is on and beats ours by over 1pp.
    for (const [name, other] of assets) {
      if (name === asset || other.qty > 0n) continue;
      if (!trendOn(other)) continue;
      if (rLongGreaterBy(other, s, 1n, 100n)) {
        s.pending = { side: 'sell', pct: SELL_PCT, e, closeAtDecision: k, t: t as number };
        s.noBuyBefore = (t as number) + COOLDOWN_MS;
        return { action: 'sell', pct: SELL_PCT };
      }
    }
    return HOLD;
  }

  // Flat: entries.
  if (inGuard || (t as number) < s.noBuyBefore) return HOLD;
  if (s.lines > NO_ENTRY_AFTER_LINES) return HOLD;
  if (anyPending() || anyHeld()) return HOLD; // one position at a time
  if (!trendOn(s)) return HOLD;
  // Must be the strongest trend-on asset; the better one is bought on its
  // own line later in the step.
  for (const [name, other] of assets) {
    if (name === asset) continue;
    if (!trendOn(other)) continue;
    if (rLongGreaterBy(other, s, 0n, 1n)) return HOLD;
  }
  if (e === 0n) return HOLD;
  // Size by free BTC so the order can never be rejected for funds.
  let pct = Number((balance * 100n) / e);
  if (pct > BUY_PCT) pct = BUY_PCT;
  if (pct < MIN_PCT) return HOLD;
  s.pending = { side: 'buy', pct, e, closeAtDecision: k, t: t as number };
  return { action: 'buy', pct };
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out
  // per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
