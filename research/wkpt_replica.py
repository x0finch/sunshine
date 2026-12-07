"""Reproduce the reference WKPT report (2019-06-15 to 2026-12-06) with model prices.

The reference prices each put off SABR parameters fitted every minute; those are not
public. This replica stands in for them with:
- spot: Deribit BTC-PERPETUAL hourly open (the reference's ticker source is the perpetual);
- expiry exactly 48 hours after Friday 18:00 UTC, settled at the perpetual's Sunday
  18:00 open, as in the reference (no venue lists that expiry);
- the strike solved for an exact -0.25 Black-Scholes delta, no listing grid;
- the put's implied volatility = DVOL at entry x K, where K is the ratio of the real
  Sunday 25-delta put's volatility to DVOL, measured on the real Deribit and OKX weeks
  (not fitted to the reference). Before DVOL starts (2021-03-24) DVOL is stood in for by
  the 7-day realized volatility x M, M being the median DVOL / realized ratio after it.

Then K is solved for the value that reproduces the reference's premium total, to show
what volatility the reference must have priced at.

Usage: uv run python research/wkpt_replica.py  (after wkpt_fetch.py and wkpt_backtest.py)
"""

from __future__ import annotations

import datetime as dt
import json
import math
import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import itertools

from wkpt_backtest import put_delta, put_usd

CACHE = pathlib.Path(__file__).parent / ".cache" / "wkpt"
START, END = dt.date(2019, 6, 15), dt.date(2026, 12, 6)
YEARS_48H = 2 / 365
REFERENCE = dict(
    pnl=2.017792, cagr=0.1591, max_dd_peak=-0.1255, win=0.8897, premium=4.433605, paid=2.415813
)


def ms(t: dt.datetime) -> str:
    return str(int(t.timestamp() * 1000))


def load():
    perp = {int(k): v for k, v in json.loads((CACHE / "perp_hourly.json").read_text()).items()}
    dvol = {
        int(k): v / 100 for k, v in json.loads((CACHE / "dvol_hourly.json").read_text()).items()
    }
    return perp, dvol


def realized(perp: dict[int, float], at: int, days: int = 7) -> float | None:
    hours = [perp.get(at - h * 3_600_000) for h in range(days * 24 + 1)]
    if any(h is None for h in hours):
        return None
    rets = [math.log(a / b) for a, b in itertools.pairwise(hours)]
    return math.sqrt(sum(r * r for r in rets) / len(rets) * 24 * 365)


def strike_for(spot: float, iv: float, t: float, target: float = -0.25) -> float:
    lo, hi = spot * 0.5, spot
    for _ in range(100):
        mid = (lo + hi) / 2
        if put_delta(spot, mid, t, iv) < target:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


def measured_ratios(perp, dvol):
    """Real Sunday 25-delta put volatility over DVOL, and DVOL over 7-day realized."""
    quotes = json.loads((CACHE / "quotes.json").read_text())
    out = {}
    for venue in ("deribit", "okx"):
        ratios = []
        for q in quotes[venue]:
            friday = dt.date.fromisoformat(q["friday"])
            at = int(ms(dt.datetime.combine(friday, dt.time(18), dt.UTC)))
            if at in dvol:
                ratios.append(q["iv"] / dvol[at])
        out[venue] = (statistics.median(ratios), statistics.mean(ratios), len(ratios))
    m = [
        dvol[t] / rv for t in dvol if t % 86_400_000 == 18 * 3_600_000 and (rv := realized(perp, t))
    ]
    out["dvol_over_rv7"] = statistics.median(m)
    return out


def weeks(perp, dvol, m: float):
    rows = []
    friday = START + dt.timedelta(days=(4 - START.weekday()) % 7)
    while friday + dt.timedelta(days=2) <= END:
        at = int(ms(dt.datetime.combine(friday, dt.time(18), dt.UTC)))
        out = at + 48 * 3_600_000
        if at in perp and out in perp:
            vol = dvol.get(at)
            source = "dvol"
            if vol is None:
                rv = realized(perp, at)
                vol, source = (rv * m if rv else None), "rv"
            if vol:
                rows.append((friday, perp[at], perp[out], vol, source))
        friday += dt.timedelta(days=7)
    return rows


def run(rows, k: float, t: float = YEARS_48H):
    equity, peak, max_dd, max_dd_btc, peak_pnl = 1.0, 1.0, 0.0, 0.0, 0.0
    premium = paid = 0.0
    wins = 0
    yearly: dict[int, float] = {}
    for friday, spot, settle, vol, _ in rows:
        iv = vol * k
        strike = strike_for(spot, iv, t)
        prem = equity * put_usd(spot, strike, t, iv) / spot
        pay = equity * max(strike - settle, 0) / settle
        before = equity
        equity += prem - pay
        premium, paid = premium + prem, paid + pay
        wins += prem > pay
        peak = max(peak, equity)
        max_dd = min(max_dd, equity / peak - 1)
        peak_pnl = max(peak_pnl, equity - 1)
        max_dd_btc = min(max_dd_btc, equity - 1 - peak_pnl)
        yearly[friday.year] = yearly.get(friday.year, 1.0) * equity / before
    years = (rows[-1][0] - rows[0][0]).days / 365.25
    return dict(
        weeks=len(rows),
        pnl=equity - 1,
        cagr=equity ** (1 / years) - 1,
        max_dd_peak=max_dd,
        max_dd_btc=max_dd_btc,
        win=wins / len(rows),
        premium=premium,
        paid=paid,
        yearly={y: v - 1 for y, v in sorted(yearly.items())},
    )


def line(name: str, r: dict) -> str:
    return (
        f"| {name} | {r['pnl']:+.3f} | {r['cagr']:.1%} | {r['max_dd_peak']:.1%} "
        f"| {r['win']:.1%} | {r['premium']:.3f} | {r['paid']:.3f} |"
    )


def main() -> None:
    perp, dvol = load()
    ratios = measured_ratios(perp, dvol)
    m = ratios["dvol_over_rv7"]
    rows = weeks(perp, dvol, m)
    k_real = ratios["okx"][0]
    lo, hi = 0.3, 3.0
    for _ in range(60):
        mid = (lo + hi) / 2
        if run(rows, mid)["premium"] < REFERENCE["premium"]:
            lo = mid
        else:
            hi = mid
    k_fit = (lo + hi) / 2
    print(f"weeks {len(rows)}, of which before DVOL {sum(r[4] == 'rv' for r in rows)}")
    print(f"DVOL / 7-day realized, median: {m:.3f}")
    for venue in ("deribit", "okx"):
        med, mean, n = ratios[venue]
        print(f"real Sunday 25d put IV / DVOL on {venue}: median {med:.3f}, mean {mean:.3f}, n={n}")
    print()
    print("| Run | PnL (BTC) | CAGR | Max DD from peak | Win | Premium (BTC) | Paid (BTC) |")
    print("|---|---|---|---|---|---|---|")
    ref = dict(REFERENCE)
    print(
        f"| Reference report | {ref['pnl']:+.3f} | {ref['cagr']:.1%} | {ref['max_dd_peak']:.1%} "
        f"| {ref['win']:.1%} | {ref['premium']:.3f} | {ref['paid']:.3f} |"
    )
    results = {}
    for name, k in (
        ("K = 1 (put priced at DVOL)", 1.0),
        (f"K = {k_real:.2f} (measured on OKX)", k_real),
        (f"K = {ratios['deribit'][0]:.2f} (measured on Deribit)", ratios["deribit"][0]),
        (f"K = {k_fit:.2f} (solved to match the reference premium)", k_fit),
    ):
        results[name] = run(rows, k)
        print(line(name, results[name]))
    print()
    for name, r in results.items():
        print(name, ", ".join(f"{y}: {v:+.1%}" for y, v in r["yearly"].items()))
    (CACHE / "replica.json").write_text(
        json.dumps({"ratios": ratios, "k_fit": k_fit, "results": results})
    )


if __name__ == "__main__":
    main()
