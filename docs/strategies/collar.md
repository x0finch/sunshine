# Collar advisor

Advice only. It never sends an order and holds no trading client. It is for someone who
holds BTC and wants to keep gains without deciding whether the market has topped.

## What it does

- Once a day (09:07 UTC) it reads the Crypto Fear & Greed index (alternative.me), the
  index price, and four years of daily closes, and puts them on the status page.
- When the price is within 3% of its four-year high **and** has risen less than 10% in
  30 days, it sends every collar that costs nothing: a put bought at the offer and the
  highest call of the same expiry whose bid pays for it, for each expiry 45 to 120 days
  out and each floor from 5% to 25% below the price. One message per spell (14 days).
- The `🛡 领口方案` button under the status page lists the same collars at any moment,
  whatever the rule says. Viewers may press it; it changes nothing.

The mood index is shown, never used: see below.

## Why this rule

`research/collar_trigger_backtest.py`, 2020-01 to 2026-11, real Deribit trades, per BTC
against plain holding, 5% haircut on each leg:

| Trigger | 30d, -10% | 30d, -20% | 90d, -10% |
|---|---|---|---|
| Always collared | -30,572 | -22,714 | -54,603 |
| Fear & Greed >= 75 | -17,137 | -23,823 | -17,913 |
| Price / 200-day average >= 1.5 | -10,767 | -3,049 | -6,765 |
| 30-day rise >= 20% | -44,476 | -18,267 | -14,779 |
| Within 3% of the high, 30-day rise < 10% | +22,957 | +3,585 | +54,554 |

A collar loses when the price keeps running, and signals of strength (greed, distance
above an average, a fast rise) fire exactly then. The rule that held up fires when the
rise has stalled. Across 16 nearby settings it was positive in 15 at 60 days and 12 at
90 days; 30 days was mixed, so offers start at 45 days.

## What it is not

- Not a top signal. It fired 7 times: 2 were cycle highs (April 2021, October 2025),
  3 were mid-cycle pullbacks of 17-27%, 2 were followed by a further rise of up to 14%.
- It missed the November 2021 high, which came straight after a fast rise.
- Seven spells over two cycles is a small sample. None was followed by a sharp rally
  through the cap; one will be. Collaring part of a holding limits that cost.
- The backtest prices at traded implied volatility with an assumed haircut, not at
  recorded order books.

## Venue notes

Offers are OKX coin-margined BTC options, priced in BTC: the put's offer and the call's
bid as quoted at that moment. One BTC of holding takes `1 / multiplier` contracts on each
side (100 at the current multiplier, read from the instrument). Both legs settle in BTC.

Settings: `config/strategy.collar.yaml`.
