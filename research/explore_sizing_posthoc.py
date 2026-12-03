"""Post-hoc (chosen AFTER seeing both halves, so its test result is contaminated): the
only shape that beat constant leverage at equal drawdown in both halves, IV/RV30, with
k fixed on the tuning period (1.39, tuning-period drawdown -30% as a taker), cap 4x.

    uv run python research/explore_sizing_posthoc.py
"""

from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_sizing_engine import load_market, simulate
from explore_sizing_final import PERIODS, constant, row, solve_constant
from explore_sizing_search import iv, rv


def edge(c):
    return min(4.0, 1.39 * iv(c) / rv(c, 30))


def main() -> None:
    market = load_market()
    for taker in (False, True):
        print(f"\n######## {'taker' if taker else 'mark'}")
        for pname, (a, b) in PERIODS.items():
            r = simulate(market, a, b, edge, taker)
            print(f"## {pname}")
            print(row("IV/RV30 x1.39", r))
            k = solve_constant(market, r["maxdd"], a, b, taker)
            print(row(f"constant same dd {k:.2f}x", simulate(market, a, b, constant(k), taker)))
            print(row("constant 1.37x", simulate(market, a, b, constant(1.37), taker)))


if __name__ == "__main__":
    main()
