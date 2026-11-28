# SMA-strike option selling

Strategy record: the original claim, what we run, how it was backtested, and what to
compare live results against. Written so that the numbers can be reproduced from this
file alone.

## 1. Summary

Sell one BTC option struck at the 30-day moving average of spot: a put when spot is above
the average, a call when below. Check once a day; buy the option back when spot crosses
its strike, otherwise hold to expiry. Coin-margined, so results are in BTC.

- Original claim (7-day tenor, idealised contract): 17.9% a year over three years.
- Our replication of that claim: 18.0%. With contracts that actually trade, the 7-day
  tenor drops to 9.4% and a 14-day tenor gives 15.5%, so we run 14 days.
- Live on OKX since 2026-11-27 at 1x leverage; 2x is the planned setting.

## 2. Original claim

Source: a public post with three backtest reports (tool unknown, run 2026-11-25).
All runs: BTC inverse options, trade time 09:00 UTC, 30-day spot SMA, strike exactly at
the SMA, notional = 100% of equity at each open, no delta hedge, 1 BTC starting capital.

| Run | Period | Tenor | Fee | PnL (BTC) | Return a year | Max drawdown | Win days | Rounds opened | Breach closes | Premium | Paid out | Fees |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| A | 2025-11-25 → 2026-11-24 | 7d | 3 bp | 0.1122 | 11.25% | -6.65% | 68.13% | 65 | 22 | 0.6718 | 0.5330 | 0.0266 |
| B | 2023-11-25 → 2026-11-24 | 7d | 3 bp | 0.6385 | 17.89% (compound) | -7.57% | 68.49% | 196 | 65 | 2.9387 | 2.1991 | 0.1010 |
| C | 2025-11-25 → 2026-11-24 | 1d | 0 | 0.1380 | 13.83% | -5.28% | 93.96% | 364 | 0 | 0.4784 | 0.3405 | 0 |

The author's stated conclusions: close on a strike breach; daily options earn nothing
after a 3 bp fee; 7 to 14 days is the best tenor; at most 2x leverage. "Win days" is the
share of days with a positive mark-to-market change, not the share of winning rounds.

## 3. Rules as implemented

Evaluated once a day at **09:00 UTC** (OKX options settle at 08:00 UTC).

1. `S` = BTC-USD index at 09:00 UTC. `SMA` = mean of the 30 daily 09:00 values ending
   today. If any of the 30 is missing: no trade, alert.
2. Side: `S > SMA` → sell a **put**; otherwise (including equal) sell a **call**.
3. If a position is open:
   - its expiry date is today or earlier → wait until the venue shows it settled, then
     continue at step 4;
   - spot is at or through its strike (put: `S <= K`; call: `S >= K`) → buy it back,
     wait until flat, then continue at step 4 the same day;
   - otherwise hold. A change of side alone never closes a position.
4. If flat, open:
   - expiry: the listed expiry whose distance in calendar days is closest to **14**,
     within **8 to 21** days; on a tie the nearer one;
   - strike: the listed strike closest to `SMA` that is out of the money (put `K < S`,
     call `K > S`), has a bid above zero and a spread of at most 25% of mid;
   - size: `floor(equity_BTC × leverage / contract_multiplier)` contracts;
   - nothing qualifies → no trade today, alert, try again tomorrow.
5. One decision per date. An open that is rejected or times out is not retried that day.

Parameters: SMA 30 days; tenor target 14, range 8–21 days; leverage 1.0 (planned 2.0);
max spread 25%. Execution: limit orders only, first at mid, conceding 25% of the spread
every 20 s, one live order at a time; an open is abandoned after 5 minutes, a close is
chased until filled (capped at 1.5 × mark).

Risk layer, independent of the rule: leverage cap 2.0; one open per day; an **emergency
close** when the position's floating loss exceeds 15% of the equity it was opened with,
or the margin ratio falls under its halt line (not yet set); trading halts on a daily
equity drop above 8% or a position mismatch with the venue. Only a human resumes.

## 4. Differences from the original

| Item | Original | Ours | Why | Effect in backtest |
|---|---|---|---|---|
| Tenor | exactly 7 days | listed expiry nearest 14 days (8–21) | a 7-day contract exists only on some days; 14 days is far less sensitive to real strikes | 7d: 18.0% → 9.4%; 14d: 18.8% → 15.5% |
| Strike | exactly the SMA | nearest listed out-of-the-money strike | strikes are discrete; an in-the-money pick would start breached | strike sits 0.6% (7d) to 1.3% (14d) from the SMA on average |
| Breach test | spot beyond strike | spot at or beyond strike | follows from "must be out of the money" | none measurable |
| Venue | Deribit data | OKX live, Deribit data for backtests | account is on OKX | untested; OKX index and book differ slightly |
| Leverage | up to 2x | 1x now, 2x planned | first live rounds validate the order path | 2x roughly doubles return and drawdown |
| Protection | none stated | emergency close, daily loss halt | a 2x book can be liquidated between daily checks | none in three years: neither fired |

Unchanged: 30-day SMA, 09:00 UTC daily check, side rule, close on breach, notional as a
share of equity, 3 bp fee assumption.

## 5. Backtest

### Data

| What | Source | Details |
|---|---|---|
| Option trades | `GET https://history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time` | `currency=BTC`, `kind=option`, `sorting=asc`, `count=1000`, window 09:00–10:00 UTC of each day, up to 4 pages; keep `instrument_name`, `iv`, `index_price`. Days 2023-10-20 to 2026-11-24. |
| Hourly spot | `GET https://www.deribit.com/api/v2/public/get_tradingview_chart_data` | `instrument_name=BTC-PERPETUAL`, `resolution=60`; open, high, low. Used only for intraday figures. |
| Sentiment | `GET https://api.alternative.me/fng/?limit=0` | Fear and Greed index, entry-filter test only. |

### Method

- **Spot** on a day: median `index_price` of the first 25 trades in the window. A day with
  no trades reuses the previous day's spot and volatilities.
- **Implied volatility** for (days to expiry, strike, type): among that day's trades take
  the expiry whose days to expiry is closest; within it prefer the same option type; take
  the strike closest to the wanted one; use the median `iv` of those trades.
- **Option value** in BTC: Black-Scholes with zero rates at that volatility, divided by
  spot. Time in years = whole calendar days / 365. No bid-ask spread.
- **Cash flows**, with `qty` = notional in BTC: open `+qty × value − qty × 0.0003`;
  buy-back `−qty × value − qty × 0.0003`; expiry `−qty × intrinsic / spot` at that day's
  09:00 spot, no fee.
- **Sizing**: `qty = equity × leverage` at each open, equity starting at 1 BTC.
- **Drawdown**: equity is marked every day (cash minus the open option's value);
  drawdown is the mark against its running peak. "Intraday" repeats the mark at every
  hourly high and low, at that day's volatility.
- **Hourly variants** (section 6): hourly bars are grouped from one 09:00 check to the
  next. *Hourly breach check*: at each hourly open after the first, close if the open is
  at or through the strike; then either decide again at once with that price as spot, or
  stay flat until the next 09:00. *Emergency line*: at each hourly open, close if
  `(value_now − premium_received) / (equity − premium_received)` exceeds the line, and
  stay flat until the next 09:00.
- **Idealised run** (matches the original): strike = SMA exactly, expiry = exactly N days.
- **Service-rule run**: the day's tradable contracts are the ones that printed in the
  window, each priced at the median `iv` of its own trades; the service's own
  `arb.core.decision.decide` picks expiry and strike exactly as in section 3. Contract
  terms as on Deribit: 1 BTC multiplier, 0.1 lot.

### Commands

```
uv sync
python research/fetch_deribit_trades.py 2023-10-20 2026-11-24   # ~1100 requests, cached
python research/ma_strike_real_iv.py                             # idealised run
uv run python research/service_rule_backtest.py                  # service-rule tables
uv run python research/sma_strike_engine_backtest.py 1 2         # same rule on the framework's engine
```

The last script is a cross-check on NautilusTrader's own `BacktestEngine`: the same data
and decision code, with the engine filling orders at real prints, settling expiries and
keeping the account. A contract that did not print on a day is priced the way the
service-rule script prices it. Over 2023-11-25 → 2026-11-24 it makes the same 215
decisions and returns 15.4% a year at 1x (drawdown -6.6%) and 32.5% at 2x (-13.0%),
against 15.5% (-6.1%) and 32.5% (-12.6%). The drawdown differs because the engine marks
at single real prints.

### Results: idealised run against the original

| Case | Return a year | Max drawdown | Rounds | Breach closes | Premium | Paid out | Fees |
|---|---|---|---|---|---|---|---|
| Original B (3y, 7d) | 17.89% | -7.57% | 196 | 65 | 2.939 | 2.199 | 0.101 |
| **Ours, same case** | **18.0%** | **-7.7%** | **195** | **65** | **2.960** | **2.216** | **0.102** |
| Original A (1y, 7d) | 11.25% | -6.65% | 65 | 22 | 0.672 | 0.533 | 0.027 |
| Ours, same case | 10.4% | -7.0% | 64 | 22 | 0.672 | 0.542 | 0.026 |
| Original C (1y, 1d, no fee) | 13.83% | -5.28% | 364 | 0 | 0.478 | 0.341 | 0 |
| Ours, same case | 12.1% | -5.5% | 364 | 0 | 0.471 | 0.351 | 0 |
| Ours, 1d with 3 bp | 0.4% | -7.3% | 364 | 0 | | | 0.110 |
| Ours, 3y, 14d | 18.8% | -7.7% | 116 | 55 | 3.290 | 2.544 | 0.070 |
| Ours, 3y, 7d, hold to expiry | 15.0% | -20.4% | 156 | 0 | | | |

The claim reproduces. Closing on a breach is what holds the drawdown down.

### Results: service-rule run (3 years, 3 bp)

| Tenor (range) | Leverage | Return a year | Max drawdown | Intraday drawdown | Worst day | Opens | Breach closes | Expired |
|---|---|---|---|---|---|---|---|---|
| 7d (4–14) | 1x | 9.4% | -9.7% | -13.0% | -4.8% | 195 | 61 | 133 |
| **14d (8–21)** | **1x** | **15.5%** | **-6.1%** | **-11.4%** | **-3.4%** | **108** | **41** | **66** |
| 14d (8–21) | 2x | 32.5% | -12.6% | -23.6% | -7.1% | 108 | 41 | 66 |
| 14d (8–21) | 3x | 51.4% | -18.9% | -34.6% | -10.4% | 108 | 41 | 66 |
| 14d (8–21), last year only | 1x | 16.7% | -3.4% | -3.9% | -1.9% | 34 | 12 | 21 |

**These are the targets for live comparison.** Expect live to fall short by the bid-ask
spread, which is not modelled.

## 6. Rejected variants

All on the service-rule run, 14-day tenor, three years.

| Variant | Result | Why rejected |
|---|---|---|
| 7-day tenor | 9.4%, -9.7% | discrete strikes cost it half its return |
| Hold to expiry, no breach close (idealised 7d) | 15.0%, -20.4% | drawdown nearly triples |
| Daily options | 0.4% after fees | the fee eats the premium |
| Breach check every hour, reopen at once | 1x 7.0% / 2x 13.5%, drawdown -13.8% / -26.6% | intraday crossings mostly reverse; 73 closes instead of 41 |
| Breach check every hour, reopen at 09:00 | 1x 11.3% / 2x 23.8% | lower return, intraday drawdown no better (-12.4% / -25.1%) |
| Emergency line at 5% or 7.5% (2x) | 30.2% / 30.4%, drawdown -16.9% / -17.1% | fires on ordinary swings (6 and 1 times) |
| 3x leverage | 51.4%, -18.9% | worst position loss 15.1%: every tested emergency line fires |
| Entry filters (2x, baseline 32.5%) | see below | none is better in both halves of the sample |

Worst floating loss of a single position, as a share of equity: 1x 4.8%, 2x 9.9%, 3x
15.1%. The 15% emergency line therefore never fired at 1x or 2x.

Entry filters veto an open; the service then stays flat and looks again the next day.
Halves split at 2025-05-25.

| Filter (open only if …) | Return a year | Max drawdown | Days vetoed | First half | Second half |
|---|---|---|---|---|---|
| none | 32.5% | -12.6% | 0 | 35.4% | 29.5% |
| 14d ATM IV > 14d realized vol | 34.9% | -13.3% | 128 | 40.5% | 23.7% |
| IV > realized vol + 5 points | 25.8% | -11.6% | 238 | 38.9% | 14.3% |
| IV rose less than 15% in 3 days | 33.6% | -13.7% | 13 | 35.2% | 32.2% |
| IV rank over 90 days ≥ 50% | 27.3% | -18.4% | 332 | 42.3% | 13.6% |
| IV rank over 90 days ≥ 20% | 35.1% | -15.3% | 132 | 46.0% | 25.0% |
| prior day move under 4% | 31.1% | -14.0% | 22 | 34.0% | 28.3% |
| prior day high-low range under 6% | 25.4% | -15.7% | 29 | 23.2% | 27.7% |
| Fear and Greed > 20 | 28.8% | -12.6% | 72 | 36.2% | 21.7% |
| Fear and Greed between 25 and 75 | 29.9% | -13.0% | 143 | 43.9% | 17.0% |
| Fear and Greed < 75 | 32.5% | -12.3% | 70 | 35.2% | 29.5% |

Not tested: volume signals; scaling size by a signal instead of vetoing.

## 7. Limitations and live record

- No bid-ask spread or partial fills; a breach close happens near the money, where
  spreads are widest.
- Three years, with no single-day move above 20%. The emergency close is untested by
  history.
- Backtests use Deribit; live trades on OKX, whose demo book does not quote strikes far
  from spot, so demo cannot validate how often the strategy opens.
- Returns are in BTC. A falling BTC price can make a BTC gain a USD loss.
- OKX requires more than 10,000 USD in the trading account to enable options.

Live configuration since 2026-11-27: OKX sub-account, BTC-USD options (0.01 BTC per
contract), 14-day target, leverage 1.0, emergency line 15%, daily loss halt 8%, margin
ratio lines unset. First observed fee: 3 bp of notional, as assumed.

| Period | Leverage | Return (BTC) | Max drawdown | Opens | Breach closes | Target for the period | Notes |
|---|---|---|---|---|---|---|---|
| | | | | | | 1x: 15.5% a year, -6.1% | |
