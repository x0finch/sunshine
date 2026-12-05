# Polymarket BTC 5-minute Up/Down (paper)

Strategy record: the rule, how it was backtested, what is and is not proven, and what the
validation environment must show before any real money is considered.

## 1. Summary

Every five minutes Polymarket lists "Bitcoin Up or Down". We estimate the probability of
"Up" from the reference price, and buy whichever side trades at least 8 cents under that
estimate after the fee. One trade a window, $5 a trade, held to resolution.

- Backtest, seven days, parameters chosen with one day held out in turn: +10.9% a trade
  when the order lands within one second (t = 2.05, 719 trades), +4.4% at two seconds
  (t = 1.1), -1.3% at three.
- So the edge is small, statistically weak, and exists only for a fast order. Paper only.

## 2. The market

- Slug `btc-updown-5m-<start>`, `start` a Unix time divisible by 300. Two tokens, Up and
  Down; the winner pays 1, the loser 0. Collateral pUSD, tick 0.01, minimum 5 shares.
- Resolves Up when the Chainlink BTC/USD 60-second average at the end of the window is at
  or above the same average at its start.
- Observed, not specified by the venue: the boundary value equals the mean of the 60
  one-second samples ending 3 seconds before the boundary (three of four boundaries
  checked; the fourth matched at 2 seconds).
- Taker fee per share `0.05 * p * (1 - p)`; makers pay nothing. The rate is read from
  each instrument.

## 3. The rule

Code: `arb.core.updown` (pure), `arb.strategies.pm_updown` (orchestration).

1. Strike = mean of the samples `start-62 .. start-3`.
2. Each second, model the reference price as a driftless random walk with the volatility
   of the last 900 seconds, measured on 30-second changes (see the first paper result). Before the closing average starts, P(Up) depends on the
   distance to the strike and the time left; inside it, the seconds already seen are fixed.
3. Buy the side whose `probability - ask - fee >= 0.08`, if its ask is within 0.15-0.85
   and the window is 5-235 seconds old. Limit order at the ask plus 0.02, immediate-or-cancel.
4. Nothing is sent when the reference feed is older than 4 seconds, covers less than 80%
   of the seconds it should, or the quote is older than 3 seconds or has no size.

Settings: `config/strategy.pm_updown.yaml`. Limits (human-owned):
`config/risk.pm_updown.yaml`.

## 4. Backtest

```
python research/pm_updown_fetch.py 7
uv run python research/pm_updown_backtest.py lodo
```

- Data: every public trade of each market, the resolved outcome, and one-second OKX
  BTC-USDT closes standing in for Chainlink (no public history of that stream exists;
  the stand-in reproduces 98.3% of outcomes).
- No historical order book exists. An ask is inferred from prints, and an order fills only
  if a taker buy printed at or below its limit in the second it arrives.
- Parameters are chosen on six days and judged on the seventh, for each day in turn.

| Order delay | Trades | Return a trade | t |
|---|---|---|---|
| 1 s | 719 | +10.9% | 2.05 |
| 2 s | | +4.4% | 1.1 |
| 3 s | | -1.3% | |
| 1 s, untuned baseline | | +8.6% | 2.06 |

Tuning adds little over the baseline, which is the reassuring part. The chosen values
were stable across the held-out days: edge 0.08, price 0.15-0.85, volatility window 900 s.

## 5. Not proven

- Seven days is one market regime. A t of 2 on a rule chosen among many is weak.
- Fills are inferred from prints, not from a book: real fill rates may be lower.
- The stand-in price is not the settlement stream; the live feed arrives 0.7-1.7 s late
  and drops samples.
- Real order delay to Polymarket from where we would run is unmeasured, and the result
  turns negative between two and three seconds.

## 6. Validation environment

`sunshine-sandbox` runs this rule on live quotes with the framework's simulated venue: real
fee model, a configured order delay (`config/env/sandbox.yaml`, 500 ms), fills only
against the quoted top of book, settlement from the venue's real resolution.

Compare with the backtest after at least 500 settled trades (about four days):
return a trade (`arb_paper_pnl / arb_paper_staked`), win rate, and the share of orders
that fill (`arb_paper_orders`). Promotion to real funds needs that comparison in a pull
request, a measured order delay, and a human decision.

## Paper results

### 2026-12-02: the model was overconfident

First two hours on the sandbox with the real reference stream: 19 trades, 6 won, -48.7 on
5 a trade. The strikes were right (they match the venue's own `priceToBeat` to within
0.3). The volatility was not. The backtest ran on one-second exchange closes; the live
reference is Chainlink's stream, which is smoothed. Eleven minutes of it, recorded that
day:

| Change measured over | Implied per-second volatility | Against one second |
|---|---|---|
| 1 s | 3.00 | 1.00 |
| 10 s | 3.96 | 1.32 |
| 30 s | 4.57 | 1.52 |
| 120 s | 5.39 | 1.80 |

With a volatility 1.5 times too low the model called 0.84 what the market priced at
0.72. Rescaling the 19 trades' probabilities by that factor brings their average from
0.77 to 0.70 against an average price of 0.65, and leaves 3 of the 19 above the minimum
edge. `vol_step_secs: 30` now measures the volatility on 30-second changes.

What this does not show: that an edge remains. The reference arrives a median 1.3
seconds late (90th percentile 1.8), and the backtest found a positive return only for an
order landing within one second. Expect few trades; judge the rule again after a few
hundred.

### 2026-12-02: the market's prices are fair

After the volatility fix the rule bought only underdogs (0.17 to 0.36) and was up 18.5 on
six trades, one of them an 18.6 win. To see whether the market underprices underdogs,
`research/pm_updown_calibration.py` compares price paid with realised win rate on the
seven cached days (2,016 markets; one observation per market and price band, the first
taker buy in seconds 5 to 235):

| Price band | Observations | Mean price | Won | Return a dollar after the fee | t |
|---|---|---|---|---|---|
| 0.05-0.15 | 1,865 | 0.135 | 0.128 | -10.8% | -1.9 |
| 0.15-0.25 | 1,995 | 0.225 | 0.224 | -4.5% | -1.1 |
| 0.25-0.35 | 2,003 | 0.325 | 0.333 | -0.8% | -0.3 |
| 0.35-0.45 | 1,935 | 0.405 | 0.421 | +1.0% | +0.4 |
| 0.45-0.55 | 1,755 | 0.482 | 0.483 | -1.9% | -0.7 |
| 0.55-0.65 | 1,932 | 0.586 | 0.576 | -3.7% | -1.9 |
| 0.65-0.75 | 1,996 | 0.663 | 0.654 | -3.1% | -1.9 |
| 0.75-0.85 | 2,006 | 0.756 | 0.748 | -2.3% | -1.8 |
| 0.85-0.95 | 1,910 | 0.855 | 0.853 | -1.0% | -1.1 |

Underdogs under 0.35 cost 0.231 on average and won 0.231 of the time: no bias, and -5.2%
a dollar after the fee. No band is profitable beyond noise, in either half of the window,
and the underdog result changes sign from day to day. So where the model disagrees with
the price by eight points, the price is the better estimate, and the six-trade gain is
luck. Without a faster reference than the market's there is no edge here to find by
tuning the model.


### 2026-12-03: stopped

After the volatility fix the rule stood at 238 trades, 113 won, +89.7 at 05:15 UTC on
2026-12-03, about 1.3 standard deviations above what fair prices give. Later the same
day it hit its 100-dollar daily loss limit and stopped ordering, which gave all of that
back. That is what fair prices predict, and it agrees with the calibration result above.
The sandbox was switched off the same day.
