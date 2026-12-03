"""Diagnostic only (nothing is selected from it): does any shape beat constant leverage at
equal drawdown in BOTH halves? k is solved separately in each half so the scheme's
drawdown equals that of constant 1.37x in that half. Taker fills.

    uv run python research/explore_sizing_halves.py
"""

from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_sizing_combos import COMBOS
from explore_sizing_engine import END, START, TEST_START, TUNE_END, load_market, simulate
from explore_sizing_search import SHAPES, scaled, solve_k


def main() -> None:
    market = load_market()
    halves = [(START, TUNE_END), (TEST_START, END)]
    targets = [simulate(market, a, b, lambda c: 1.37, True) for a, b in halves]
    print("constant 1.37x:", [(round(t["cagr"], 1), round(t["maxdd"], 1)) for t in targets])
    both = 0
    shapes = {**SHAPES, **{f"combo {k}": v for k, v in COMBOS.items()}}
    for name, shape in shapes.items():
        cells, wins = [], 0
        for (a, b), t in zip(halves, targets, strict=True):
            k = solve_k(market, shape, t["maxdd"], True, a, b)
            r = simulate(market, a, b, scaled(shape, k), True)
            wins += r["cagr"] > t["cagr"] + 0.5
            cells.append(f"cagr {r['cagr']:6.1f} (vs {t['cagr']:5.1f}) avgL {r['avg_lev']:4.2f}")
        both += wins == 2
        print(f"{name:36} {' | '.join(cells)} {'BOTH' if wins == 2 else ''}")
    print(f"\n{both} of {len(shapes)} shapes beat constant by >0.5 pt in both halves")


if __name__ == "__main__":
    main()
