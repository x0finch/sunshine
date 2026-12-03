"""Move cap combined with the other in-sample survivors. In-sample only, taker fills.

uv run python research/explore_sizing_combos.py
"""

from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_sizing_engine import START, TUNE_END, by_year, load_market, simulate
from explore_sizing_search import SHAPES, dd, iv, line, loss15, rv, scaled, solve_k


def cap(c):
    return 0.08 / loss15(c)


COMBOS = {
    "move cap": cap,
    "move cap x puts 0.5": lambda c: cap(c) * (0.5 if c.opening.put else 1.0),
    "move cap x puts 0.75": lambda c: cap(c) * (0.75 if c.opening.put else 1.0),
    "move cap x iv/rv30": lambda c: cap(c) * iv(c) / rv(c, 30),
    "move cap x 0.6/rv7": lambda c: cap(c) * 0.6 / rv(c, 7),
    "move cap x sqrt(0.6/rv7)": lambda c: cap(c) * (0.6 / rv(c, 7)) ** 0.5,
    "move cap x dd cut (1+2dd)": lambda c: cap(c) * max(0.25, 1 + 2 * dd(c)),
    "move cap, min with 0.6/rv7 x2": lambda c: min(cap(c), 2 * 0.6 / rv(c, 7)),
    "move cap x half after breach": lambda c: cap(c) * (0.5 if c.last_close == "breach" else 1),
    # Loss of an adverse move scaled to the move the market itself expects over one day.
    "1-day 3-sigma move cap": lambda c: 0.05 / _sigma_loss(c, 3),
}


def _sigma_loss(c, n):
    from explore_sizing_probe import move_loss

    return move_loss(c, min(0.5, n * iv(c) / 365**0.5))


def main() -> None:
    market = load_market()
    for target in (-20.0, -30.0):
        print(f"\n## in-sample dd {target}")
        print(
            line(
                "constant",
                simulate(
                    market,
                    START,
                    TUNE_END,
                    scaled(SHAPES["constant"], solve_k(market, SHAPES["constant"], target)),
                    True,
                ),
            )
        )
        for name, shape in COMBOS.items():
            k = solve_k(market, shape, target)
            r = simulate(market, START, TUNE_END, scaled(shape, k), True)
            years = " ".join(f"{y}:{v:6.1f}" for y, v in by_year(r["marks"]).items())
            print(line(f"{name} k={k:.2f}", r), years)


if __name__ == "__main__":
    main()
