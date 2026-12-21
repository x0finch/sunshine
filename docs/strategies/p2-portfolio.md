# P2 portfolio with scheme 6: rules and evidence

Status: a candidate. Nothing here runs in the sandbox or live. The rules were fitted to an
outside author's chart (`research/p1p2_replicate.py`), so past results flatter them.

## 1. Rules

One account, BTC-USD coin-margined options, sizes from total equity (cash plus open
positions at mark) at the moment of the trade, rounded down to whole contracts, never
adjusted while a position is open. All times are UTC. "Spot" is the BTC perpetual's price
at the top of the hour, as in the backtest.

| | Leg A: scheme 6 | Leg B: weekend butterfly | Leg C: trend buyer |
|---|---|---|---|
| When | daily 00:00, if flat | Friday 16:00 | daily 09:00 |
| Trade | sell one put if spot is above the 30-day average, else one call | sell the call and put nearest spot; buy the call nearest 4.5% above and the put nearest 4.5% below that strike | 6-day EMA crosses the 60-day EMA: up buys a call, down a put |
| Strike | listed strike nearest the average | as above | delta nearest 0.40 |
| Expiry | nearest 7 days, 4 to 10 allowed | Sunday 08:00 | nearest 14 days, 8 to 21 allowed |
| Skip when | spot within 1% or beyond 20% of the average, or premium under 0.002 BTC | any of the four legs has no quote | volatility rank over the past 365 days is 38% or higher |
| Exit | hourly: buy back once spot is at or through the strike; else expiry | expiry | expiry |
| Full size | notional 1.0 x equity | 1.0 x equity on each leg | 1% of equity in premium |

Details the chart never gave, now fixed:

- **Average (A):** the 00:00 prices of today and the 29 days before.
- **After a stop (A):** no new trade before the next 00:00. No stop in the last two hours.
- **No price (A):** try the next nearest expiry. Premium too small: skip the day.
- **Volatility rank (C):** DVOL at the hour of the check, strictly below 38%.
- **Overlap (C):** a new cross may open a second option while the first is held.

Needed for trading but **not in the backtest**:

- **Butterfly order:** buy both wings first, then sell the body. If the body does not fill,
  sell the wings back; never hold a short body without both wings.
- **Recommended size: half** (0.5 / 0.5 / 0.1), see section 3.

## 2. Backtest

`research/p2_account.py`: Deribit prices, 2020-02-06 to 2026-12-20, one account marked
hourly. A year / max drawdown:

| | 2020-02..2022-12 | 2023-01..2026-12 | Whole |
|---|---|---|---|
| Earlier scripts (legs added up, Deribit's average spread) | 45.6 / -16.3 | 41.6 / -7.3 | 43.3 / -16.3 |
| One account, no costs beyond the trading fee | 49.8 / -17.4 | 47.6 / -7.4 | 48.5 / -17.4 |
| One account, Deribit's average spread | 44.2 / -18.1 | 40.9 / -7.6 | 42.3 / -18.1 |
| **Main: OKX's spread, full size** | 30.3 / -20.1 | 31.1 / -8.2 | **30.8 / -20.1** |
| **Main, median of 24 pairs of check hours** | 29.3 / -24.1 | 27.8 / -10.6 | **28.3 / -24.1** |
| **Main, half size** | 14.5 / -10.4 | 14.8 / -4.2 | **14.7 / -10.4** |
| Main without leg C | 32.7 / -20.1 | 17.9 / -8.5 | 23.9 / -20.1 |
| Leg A alone | 21.6 / -10.5 | 4.8 / -9.1 | 11.6 / -10.5 |
| Leg B alone | 9.3 / -18.7 | 12.6 / -7.0 | 11.2 / -18.7 |

**Other rules for leg A**, full size, median of 24 check hours (`research/p2_account_legs.py`;
improved = the live 14-day rule with scheme 6's hourly stop and filters):

| P2 with | 2020-02..2022-12 | 2023-01..2026-12 | Whole | Leg A alone since 2023 |
|---|---|---|---|---|
| Scheme 6 | 24.5 / -24.1 | 30.4 / -10.3 | 28.1 / -24.1 | 4.2 / -9.7 |
| Improved | 37.9 / -17.3 | 31.4 / -11.9 | 34.5 / -17.3 | 5.1 / -10.4 |
| Live rule | 24.4 / -27.8 | 33.8 / -14.1 | 29.2 / -27.8 | 7.1 / -13.7 |

The improved rule's lead is all from before 2023; since then the three are close.

## 3. What an independent review found

- **Drawdown was understated.** On 2021-04-18 BTC fell from 58,909 to 49,288 within an hour.
  Full size is 29.9% under its peak inside that hour, half size 15.6%.
- **March 2020 was missed by luck:** leg A happened to be short a call. Replaying that crash
  from every sixth hour gives a worst loss of 31% at full size and 16% at half size; one
  start in twenty loses more than 22% or 11%. An instant 50% fall wipes out full size.
- **Costs were too low.** OKX quotes in steps of 0.0005 from a price of 0.005. Its half
  spread was 0.0004 to 0.0006 there, against the 0.0001 to 0.0002 assumed before.
- **Leg C rests on few trades:** 38 in seven years, and most of its profit from five. It
  adds 13 of the 31 points a year since 2023.
- **The butterfly's hour matters.** Opened between 09:00 and 14:00 it earns about half
  or less of what it earns from 16:00.
- **Harmless:** payoffs and fees match hand checks; no weekend was skipped; margin peaked
  at 57% of equity. Some volatilities use prints up to three hours after the decision;
  using only later prints costs 4.5 points a year.

## 4. Open questions

1. **OKX's spread on Friday at 16:00.** The main result rests on one look at the book, on a
   Monday evening. Between the two spreads tested lie 11 points a year. Record it weekly.
2. OKX's settlement fee, and whether two-day options are exempt (2 bp assumed).
3. Whether four legs fill together, and at what size.
4. Whether leg A still has an edge: 4.8% a year since 2023.

## 5. What the live risk layer blocks today

`risk/gate.py` allows one position, one new cycle a day, and only selling to open; legs B
and C need several positions and buying to open. Only a human changes `config/risk*.yaml`.
The sandbox comes first in any case.
