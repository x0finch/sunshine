"""Out-of-sample and whole-period report for the schemes fixed on 2019-07..2022-12.

Pre-registered before this script was first run (k chosen so the tuning-period drawdown
with taker fills was -30%, leverage capped at 4x):

    A  move cap:          notional = equity * min(4, 0.12 / L15)
    B  move cap x edge:   notional = equity * min(4, 0.1136 / L15 * IV / RV30)

L15 is the loss, in BTC per BTC of notional, that an instant 15% move of spot toward the
strike would cause on the option about to be sold (repriced at today's volatility of that
strike, net of the premium received). IV is the 14-day at-the-money implied volatility,
RV30 the 30-day realized volatility of the daily 09:00 index.

    uv run python research/explore_sizing_final.py
"""

from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import explore_sizing_engine as eng
from explore_sizing_engine import END, START, TEST_START, TUNE_END, by_year, load_market, simulate
from explore_sizing_search import iv, loss15, rv

MAX_LEV = 4.0
SCHEMES = {
    "A move cap 12%/15% move": lambda c: min(MAX_LEV, 0.12 / loss15(c)),
    "B move cap x IV/RV30": lambda c: min(MAX_LEV, 0.1136 / loss15(c) * iv(c) / rv(c, 30)),
}
PERIODS = {
    "tune 2019-07..2022": (START, TUNE_END),
    "test 2023..2026-11": (TEST_START, END),
    "whole 2019-07..2026-11": (START, END),
}


def constant(k):
    return lambda c: k


def solve_constant(market, target, start, end, taker):
    lo, hi = 0.05, 6.0
    for _ in range(30):
        mid = (lo + hi) / 2
        r = simulate(market, start, end, constant(mid), taker)
        lo, hi = (mid, hi) if r["maxdd"] > target else (lo, mid)
    return lo


def row(name, r):
    years = " ".join(f"{y % 100:02d}:{v:6.1f}" for y, v in by_year(r["marks"]).items())
    return (
        f"  {name:30} cagr {r['cagr']:6.1f} dd {r['maxdd']:6.1f} worst {r['worst']:6.1f} "
        f"avgL {r['avg_lev']:4.2f} openL {r['avg_open_lev']:4.2f} maxL "
        f"{r['max_lev']:4.2f} | {years}"
    )


def main() -> None:
    market = load_market()
    for taker in (False, True):
        print(f"\n######## filled {'as a taker' if taker else 'at mark'}, fees 3 bp a leg")
        for pname, (a, b) in PERIODS.items():
            print(f"\n## {pname}")
            print(
                row("constant 1.37x (tuned eq-dd)", simulate(market, a, b, constant(1.37), taker))
            )
            print(row("constant 1.0x", simulate(market, a, b, constant(1.0), taker)))
            for name, shape in SCHEMES.items():
                r = simulate(market, a, b, shape, taker)
                print(row(name, r))
                k = solve_constant(market, r["maxdd"], a, b, taker)
                print(
                    row(
                        f"  constant at same dd ({k:.2f}x)",
                        simulate(market, a, b, constant(k), taker),
                    )
                )
                kl = r["avg_lev"] / 0.98  # constant k gives avg time-weighted lev about 0.98k
                print(
                    row(
                        f"  constant at same avgL ({kl:.2f}x)",
                        simulate(market, a, b, constant(kl), taker),
                    )
                )

    print("\n######## stress, whole period, taker: crossing cost multiplied / grown with distance")
    base_cross = dict(market.crossing)
    for label, scale in (("crossing x2", lambda d: 2.0), ("crossing x3", lambda d: 3.0)):
        market.crossing = {d: (s * scale(d), b * scale(d)) for d, (s, b) in base_cross.items()}
        for name, shape in [("constant 1.37x", constant(1.37)), *SCHEMES.items()]:
            print(row(f"{label} {name}", simulate(market, START, END, shape, True)))
    market.crossing = base_cross

    # Spread on far out-of-the-money options is wider than near the money: charge the
    # crossing cost as a share of premium multiplied by (1 + distance / 5%).
    def run_dist(shape):
        real = eng.simulate

        def leverage(c):
            dist = abs(c.opening.strike / c.spot - 1)
            s, b = base_cross.get(c.day, (0.0, 0.0))
            market.crossing[c.day] = (s * (1 + dist / 0.05), b * (1 + dist / 0.05))
            return shape(c)

        return real(market, START, END, leverage, True)

    for name, shape in [("constant 1.37x", constant(1.37)), *SCHEMES.items()]:
        print(row(f"crossing x(1+dist/5%) {name}", run_dist(shape)))
        market.crossing = dict(base_cross)

    print("\n######## whole period, taker, size floored to 0.1 BTC lots on a 1 BTC start")
    for name, shape in [("constant 1.37x", constant(1.37)), *SCHEMES.items()]:
        print(row(name, simulate(market, START, END, shape, True, lots=True)))


if __name__ == "__main__":
    main()
