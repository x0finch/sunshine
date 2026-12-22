# P2 portfolio: conclusion, rules and evidence

Status: a candidate, frozen on 2026-12-22. Nothing here runs in the sandbox or live. From
here on it is judged on new market data only, not on further searches of the past.

## 1. Conclusion

Worth paper-trading. Not ready for real funds, and not at full size.

| | Full size | Half size |
|---|---|---|
| Backtest, 2020-02 to 2026-12: a year / max drawdown | 34.6% / -17.2% | 16.5% / -8.9% |
| **Expected from here (a judgement, section 4)** | **about 15% a year, 5 to 25** | **about 7 to 8%** |
| Drawdown to be ready for | 20 to 25%, 35% in a bad case | about half that |
| March 2020 replayed: worst loss | 35% (42% starting at 10:00) | 18% |
| March 2020 replayed: starts that fall under OKX's maintenance margin | 13% | 0% |

Returns are in BTC. The recommended size is half. The live strategy stays as it is.

## 2. Rules

One account, BTC-USD coin-margined options, sized from total equity (cash plus open
positions at mark) at the moment of the trade, never adjusted while open. Times are UTC.
"Spot" is the BTC perpetual at the top of the hour.

| | Leg A: improved MA30 | Leg B: weekend butterfly | Leg C: trend buyer |
|---|---|---|---|
| When | daily 09:00, if flat | Friday 16:00 | daily 09:00 |
| Trade | sell a put if spot is above the 30-day average, else a call | sell the call and put nearest spot; buy the call nearest 4.5% above and the put nearest 4.5% below that strike | 6-day EMA crosses the 60-day EMA: up buys a call, down a put |
| Strike | out of the money, nearest the average | as above | delta nearest 0.40 |
| Expiry | nearest 14 days, 8 to 21 allowed | Sunday 08:00 | nearest 14 days, 8 to 21 allowed |
| Skip when | spot within 1% or beyond 20% of the average, or premium under 0.002 BTC | any leg has no sane quote | volatility rank over 365 days is 38% or higher |
| Exit | hourly: buy back once spot is at or through the strike; else expiry | expiry | expiry |
| Full size | notional 1.0 x equity | 1.0 x equity on each leg | 1% of equity in premium |
| Half size | 0.5 x | 0.5 x | 0.5% |

- **Average (A):** the 09:00 prices of today and the 29 days before.
- **After a stop (A):** no new trade before the next 09:00. No stop in the last two hours.
- **No price (A):** try the next nearest expiry. Premium too small: skip the day.
- **Volatility rank (C):** DVOL known at the check, strictly below 38%.

Needed for trading but not in the backtest: every order has a limit price (one archived
wing worth 0.0016 was offered at 0.572); the butterfly buys both wings before it sells the
body, and never holds a short body without them.

## 3. Backtest

`research/p2_final.py`: one account, marked hourly, Deribit prices, OKX's spread, 0.03% fee
capped at 12.5% of the price, 2 bp settlement fee. A year / max drawdown:

| | 2020-02..2022-12 | 2023-01..2026-12 | Whole |
|---|---|---|---|
| Full size | 37.0 / -17.2 | 32.9 / -11.2 | 34.6 / -17.2 |
| Half size | 17.5 / -8.9 | 15.7 / -5.7 | 16.5 / -8.9 |
| Full, without leg C | 39.5 / -17.2 | 19.6 / -11.2 | 27.6 / -17.2 |

| By year | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 | 2026 |
|---|---|---|---|---|---|---|---|
| Full size | +50% | +48% | +12% | +63% | +33% | +17% | +22% |

**Why the number fell from the first 43%.** That was P2 with scheme 6 as leg A, legs added
up and Deribit's average spread. One account marked hourly gives 42%; paying OKX's spread
gives 31% (`research/p2_account.py`). Using the improved rule as leg A gives the 34.6%
above (`research/p2_account_legs.py`).

## 4. What three independent reviews found

Scripts and outputs: `research/p2_review/`.

**The arithmetic holds.** An engine written from the rules alone gave 33.1 / -18.4 before
its author saw ours. By period it was further off (40.7 and 27.8 against 37.0 and 32.9),
traced to its fill rule and to one trade. Errors found in ours, all left as they are
because correcting them would raise the result or barely move it:

- Before DVOL (2021-03) the volatility rank often uses a stale value, because the chosen
  expiries were not listed yet. Corrected, the whole period gives 38.7%, nearly all from
  one put bought before March 2020.
- DVOL is read one hour ahead: -0.2 points.
- Some volatilities use prints up to three hours after the decision. With earlier prints
  only the result is higher (37 to 45% by method), with later prints only about 31%.

**The cost holds since 2023.** 955 orders since 2023 were priced on OKX's archived order
books: 32.8% a year against 32.9%, or 34.9% with OKX's published fees. OKX has no public
books before 2023. At early-2023 costs, and without the butterfly before OKX listed two-day
options (2020-07-24), 2020-22 falls from 37.0% to 26.1% and the whole to 30.4 / -18.1. At
twice our spread the whole falls to 20.5%.

**Much of it is fitted or lucky.** This is why the expectation is under half the backtest:

- Among 3,000 nearby settings the median is 23.9 / -23.6; the chosen point is at the 83rd
  percentile of return, and the 90th since 2023.
- Small changes to leg A hurt: skipping beyond 10% instead of 20% gives 25.4 / -31.8, a
  10-day tenor 26.8 / -24.4.
- Leg A earned nothing in 2025 and 2026, the butterfly nothing in 2026. Implied volatility
  over the weekend exceeded realised by 14 points in 2020-22 and 0.3 in 2026.
- Leg C made 38 trades in seven years. Without its best five it earns almost nothing, and
  it supplied nearly all of 2026.
- In its favour: it beats leverage on the live rule (alpha 23% a year, t 4.2, whole period),
  because the legs barely move together.

The 15% adds up what each leg's nearby settings earned since 2023 (about 3, 5 to 6 and 3 to
5 points), rounded up a little because walk-forward tests came out higher (24 to 32%). It
is a judgement, not a measurement.

**Liquidation.** With bought options not counted as collateral (OKX does not say), a tenth
to a seventh of starts fall under the maintenance margin at full size when March 2020 is
replayed. In the backtest itself it never happened. In a crash a stop may find no offer: on
2025-10-10, 73% of near quotes were one-sided in the worst hour.

## 5. What the sandbox has to show

1. Whether legs A and B still earn anything.
2. Whether four butterfly legs fill together, at what price against the model.
3. What stops cost in fast markets, and how many are false alarms.

## 6. What the live risk layer blocks today

`risk/gate.py` allows one position, one new cycle a day, and only selling to open; legs B
and C need several positions and buying to open. Only a human changes `config/risk*.yaml`,
and moving to live needs a human-approved pull request with sandbox results.
