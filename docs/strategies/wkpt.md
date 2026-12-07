# Weekend short put (WKPT): reference report checked against Deribit and OKX

Research only. Nothing here trades, and no strategy file or configuration exists for it.

## The reference report

Every Friday at 18:00 UTC sell a BTC put with delta 0.25 and two days to expiry, size
100% of equity, coin-margined, no hedge, held to expiry. Fees 0 bp, on the assumption that
a resting order far from the mark earns at least the fee. Prices from SABR parameters
fitted every minute, spot from the perpetual. 2019-06-15 to 2026-12-06: +2.018 BTC on 1 BTC,
15.9% CAGR, -12.55% drawdown from peak, 89% won, 4.434 BTC premium, 2.416 BTC paid out.

## 1. Reproduced with model prices (`research/wkpt_replica.py`)

Same rule, 390 Fridays. The put's volatility is DVOL x K (before DVOL starts, 7-day realized
volatility x 1.20, the median DVOL / realized ratio after it). K is the only free number;
solved so that the premium total matches the reference, everything else follows:

| | Reference | Replica, K = 0.85 |
|---|---|---|
| PnL | +2.018 BTC | +1.979 BTC |
| CAGR | 15.9% | 15.8% |
| Max drawdown from peak | -12.6% | -14.3% |
| Won | 89.0% | 91.5% |
| Paid out | 2.416 BTC | 2.455 BTC |

So the reference priced this put at about 0.85 x DVOL.

## 2. What the market really paid

The real Sunday-expiry put closest to delta -0.25 at Friday 18:00, its volatility over DVOL
at the same hour:

| Venue | Weeks | Median K | By year |
|---|---|---|---|
| Deribit (mark, from trades) | 107 | 0.66 | 0.74 / 0.67 / 0.63 (2024 / 2025 / 2026) |
| OKX (order book mid) | 199 | 0.68 | 0.73 / 0.72 / 0.67 / 0.66 (2023 to 2026) |

No year reaches 0.85. The replica at the measured K, over the reference's whole period:

| K | PnL | CAGR | Max drawdown |
|---|---|---|---|
| 0.85 (reference) | +1.98 BTC | 15.8% | -14% |
| 0.73 (highest measured year) | +0.70 BTC | 7.3% | -17% |
| 0.69 (OKX) | +0.42 BTC | 4.8% | -18% |
| 0.66 (Deribit) | +0.23 BTC | 2.8% | -19% |

## 3. Real venue backtests (`research/wkpt_fetch.py`, `research/wkpt_backtest.py`)

What a venue can actually trade: its listed Sunday expiry at 08:00 UTC (38 hours, not 48),
its listed strikes, its settlement price. Fees 0.03% of underlying capped at 12.5% of
premium; daily options pay no exercise fee.

| Run | Weeks | 1 BTC to | CAGR | Max DD | Won | Worst week |
|---|---|---|---|---|---|---|
| Deribit, mark, no fee (the reference's assumption) | 107 | 1.004 | 0.2% | -10.4% | 88% | -5.9% |
| Deribit, mark + fee | 107 | 0.980 | -1.0% | -10.3% | 87% | -6.0% |
| Deribit, bid + fee | 107 | 0.967 | -1.7% | -10.5% | 87% | -6.1% |
| OKX, mid, no fee | 199 | 1.287 | 6.7% | -13.1% | 91% | -8.4% |
| OKX, mid + fee | 199 | 1.217 | 5.1% | -13.4% | 91% | -8.4% |
| OKX, bid + fee (walks the real book) | 199 | 1.164 | 4.0% | -13.8% | 91% | -8.5% |
| OKX, mid, no fee, Deribit's window | 105 | 0.974 | -1.3% | -13.1% | 87% | -8.4% |

OKX by year (mid, no fee): 2023 +18.6%, 2024 +13.4%, 2025 +8.4%, 2026 -11.8%.
Deribit by year (mark, no fee): 2024 (from 2024-11-22) +2.6%, 2025 +7.0%, 2026 -8.5%.
The book always held the full size at the bid (100% filled every week).

## Conclusion

The reference's result comes from pricing the put about 25% richer than either venue did.
The payouts barely depend on the price model, so the excess is profit only on paper. At
real prices the same seven years give 3% to 5% a year with a deeper drawdown, and the
venue backtests agree: 4% to 7% a year on OKX since 2023, flat on Deribit since 2024-11.

## Limits

- Real prices exist only from 2023-01 (OKX order book archive) and 2024-11-22 (Deribit's
  public trade history); K for 2019 to 2022 is unknown.
- Deribit has no historical order book: "bid" is the mark less the median discount of real
  taker sells of comparable puts (4.1%, 2,748 trades).
- OKX archives are missing for six Fridays (2024-04-19, 04-26, 08-09, 11-01, 11-29,
  12-20); those weeks are skipped.
- OKX settlement before the last three months is the mean of the 1-minute index from 07:30
  to 08:00, which matched the published price within about 0.1% where both exist.
- Fees come from third-party summaries of the venues' schedules; an OKX notice of 2026
  mentions a 7% premium cap. Neither was checked against an account.
- Margin and liquidation during the weekend are not modelled.
