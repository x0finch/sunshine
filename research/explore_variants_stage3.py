"""Stage 3: combinations of the changes that helped consistently in stage 2.

Strike offset toward spot, take profit and tenor helped at every neighbouring value;
the average's window did not (its results jump between neighbours), so it is only
cross-checked at 20 and 45. Every rule is a seven-slot ladder. Tuning period only;
sorted by the taker result.

    uv run python research/explore_variants_stage3.py
"""

from __future__ import annotations

import itertools
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_variants_engine import IN_END, START, Rule, Slot, load, run
from explore_variants_stage2 import lad

TENORS = {14: (8, 21), 21: (14, 28), 28: (21, 35), 45: (35, 50)}


def grid():
    for window, off, tp, tenor in itertools.product(
        (30, 20, 45), (0.0, -0.02, -0.04), (None, 0.5, 0.7, 0.9), TENORS
    ):
        lo, hi = TENORS[tenor]
        slot = Slot(offset=off, take_profit=tp, target=tenor, lo=lo, hi=hi)
        name = f"w{window} off{off:+.0%} tp{tp or '-'} t{tenor}"
        yield name, Rule(lad(slot), window=window)


def main() -> None:
    data = load()
    rows = []
    for name, rule in grid():
        m = run(data, rule, START, IN_END)
        t = run(data, rule, START, IN_END, taker=True)
        rows.append((t.cagr, name, m, t))
    rows.sort(reverse=True, key=lambda r: r[0])
    for _, name, m, t in rows:
        print(
            f"{name:28} mark {m.cagr * 100:5.1f}% dd {m.maxdd * 100:6.1f}% "
            f"worst {m.worst_day * 100:6.1f}%"
            f" delta {m.delta:.2f} | taker {t.cagr * 100:5.1f}% dd {t.maxdd * 100:6.1f}%"
        )
    print(f"\nvariants tried here: {len(rows)}")


if __name__ == "__main__":
    main()
