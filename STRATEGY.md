# STRATEGY.md — Slow-trend rotation with a drawdown guard

## What the bot does

One decision per candle line, for that line's asset only. It holds at most one
position at a time (ETH, SOL or RAY against BTC) and otherwise sits in BTC.
It enters only a confirmed multi-hour uptrend, exits fast when the trend
breaks, and never trades on a single candle.

## Entry

On an asset's line, buy 60% of total holdings when **all** of these hold:

- the 32-candle (8h) return is above +1%;
- the 8-candle (2h) return is positive;
- this asset has the strongest 32-candle return of the assets passing the
  filter (the better one is bought on its own line later in the step);
- no position is held, no order is pending, no cooldown is running, and the
  run is not past step 280 of 288 (orders on the last steps never fill).

The buy size is capped by free BTC, so the order can never be rejected for
insufficient funds.

## Exits (sell 100% of the position)

- **Trend reversed:** the 32-candle return turns negative.
- **Trailing stop:** the close falls 2% below the highest close since
  entry — the stop trails the position up, so a winner that pulls back 2%
  from its peak is banked instead of round-tripping to entry −2%.
- **Rotation:** another asset's trend is on and beats the held asset's
  32-candle return by more than 1 percentage point.
- **Portfolio guard:** total holdings fall more than 2% below their peak —
  exit, then no entries for 2 hours.

After any sell, the asset cannot be re-entered for 1 hour (4 candles).

## Revision 2026-12-11 — the stop now trails

The first version's "trailing stop" was actually a fixed stop: 2% below
the fill price. It never moved up, so a position that ran up and then
gave it all back only exited at entry −2%. The stop now tracks the
highest close since entry and exits 2% below that peak. Same 2%
parameter — no new number, nothing re-fitted to the practice window —
just the stop doing what its name says. Re-graded on the practice
window after the change: score unchanged at 0.9307 (final 0.969357,
drawdown 3.99%, 20 trades, identical counts), so the change is purely
robustness for the unseen final window.

## Why these numbers (measured on the practice window, Dec 1–4)

The practice window is one 72-hour sample, so every number below is a
round prior from the shape of the evidence, not an optimized fit. Nothing
is keyed to a price, a time or a leg of the practice window.

- **One candle has no signal.** 15-minute log returns have negative
  autocorrelation for ETH (−0.13) and SOL (−0.16); P(up | up) ≈ 0.47.
  The expected next-candle return after an up candle is ≈ +0.00%. The
  house 1-candle momentum baseline trades against this structure.
- **Multi-hour momentum does.** Forward 16-candle returns after a
  top-tercile past return: lookback 8 → +0.30% spread over bottom
  tercile; lookback 16 → +0.30%; lookback 32 (8h) → +0.56%; lookback 64
  → +0.02% (too slow). So the trend lookback is 32 candles with an
  8-candle confirmation.
- **Fees dominate short trades.** One candle of volatility is 0.31–0.46%;
  one trade costs 0.30%, a round trip 0.60%. The bot therefore trades
  rarely (a few times per 72h) and holds for hours.
- **Drawdown is half the score.** Score = final BTC × (1 − worst
  drawdown), so a 10% gain with a 5% drawdown (1.045) loses to a 7%
  gain with a 1% drawdown (1.059). Hence the 60% size cap, the 2%
  trailing stop and the 2% portfolio guard.
- **The practice window was a BTC crash, not an alt rally.** BTC/USD
  fell 11.28% while alts rose 7–10% against BTC, almost all of it in the
  second half. A strategy that only works when alts rally would fail a
  window where BTC rallies; this one sits in BTC unless a trend confirms.
- **Assets move together.** 15-minute return correlations are +0.49 to
  +0.78, so holding two at once adds little. One rotating position is
  simpler and cheaper.

## What it deliberately does NOT do

- **No replay of the practice window.** The dev leaderboard top 25 all
  score ≈ 1.4295 by replaying a dynamic-programming schedule computed on
  the known practice candles. That schedule is keyed to practice-window
  legs; the final window (Dec 11–14) is a different 72 hours recorded
  after entries close, so the replay has no edge there — and the
  hindsight check holds entries whose final score beats their score on
  19 perturbed twins by 3.00 SOL or more. This bot's decisions are a
  pure function of past closes and behave the same on any window.
- **No fitted parameters.** Entry +1%, stops and guard at 2%, size 60%,
  rotation margin 1pp — round numbers, chosen from the diagnostics
  above, to be validated (not tuned) on the practice window's two halves
  and on the dev grade after submission.
- **No randomness, no clocks, no floats.** All comparisons are BigInt
  cross-multiplications, so the two grading runs always agree.

## Ledger mirror

The bot tracks its own BTC balance, positions and pending orders in BigInt
exactly as the replay does: buys and sells fill at the asset's next
candle open with a 0.3% fee (keep 9970/10000); a sell asking for more
than the position holds closes the whole position; an order whose asset
has no candle at the next step is rejected. Total holdings E = BTC
balance + positions valued at their latest closes; pending buys' BTC
still counts in E until the fill.
