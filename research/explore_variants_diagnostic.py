"""Does doing well on 2019-2022 predict doing well on 2023-2026 in this family?

Runs every stage-3 combination on both periods (taker fills) and prints the rank
correlation, plus the combinations that beat the baseline in both. Not used to choose
anything: it measures how much the in-sample ranking can be trusted. Also tries a true
ladder (slot i may open only on days i mod 7 after the start) since an ordinary ladder
collapses into one position after the first breach.

    uv run python research/explore_variants_diagnostic.py
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import replace

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import explore_variants_engine as eng
from explore_variants_engine import END, IN_END, SPLIT, START, Rule, Slot, load, run
from explore_variants_stage3 import grid


def ranks(xs):
    order = sorted(range(len(xs)), key=lambda i: xs[i])
    out = [0] * len(xs)
    for r, i in enumerate(order):
        out[i] = r
    return out


def spearman(a, b):
    ra, rb = ranks(a), ranks(b)
    n = len(a)
    ma, mb = sum(ra) / n, sum(rb) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(ra, rb, strict=True))
    va = sum((x - ma) ** 2 for x in ra) ** 0.5
    vb = sum((y - mb) ** 2 for y in rb) ** 0.5
    return cov / (va * vb)


def main() -> None:
    data = load()
    base_in = run(data, Rule(), START, IN_END, taker=True).cagr
    base_out = run(data, Rule(), SPLIT, END, taker=True).cagr
    rows = []
    for name, rule in grid():
        a = run(data, rule, START, IN_END, taker=True)
        b = run(data, rule, SPLIT, END, taker=True)
        rows.append((name, a.cagr, b.cagr, a.maxdd, b.maxdd))
    print(f"combinations: {len(rows)}; baseline taker in {base_in:.1%}, out {base_out:.1%}")
    print(
        f"rank correlation in vs out: {spearman([r[1] for r in rows], [r[2] for r in rows]):+.2f}"
    )
    top = sorted(rows, key=lambda r: -r[1])[:10]
    print("in-sample top 10 -> out-of-sample:")
    for r in top:
        print(f"  {r[0]:28} in {r[1]:6.1%}  out {r[2]:6.1%}")
    both = [r for r in rows if r[1] > base_in and r[2] > base_out]
    print(f"beat the baseline in both periods: {len(both)} of {len(rows)}")
    for r in sorted(both, key=lambda r: -min(r[1], r[2])):
        print(f"  {r[0]:28} in {r[1]:6.1%} dd {r[3]:6.1%}  out {r[2]:6.1%} dd {r[4]:6.1%}")

    print("\ntrue ladder: slot i opens only on days i mod 7 (taker)")
    original = eng.pick_expiry

    def weekday_gate(n):
        def pick(listed, day, slot):
            if (day - START).days % n != slot.delay:
                return None
            return original(listed, day, slot)

        return pick

    for n in (1, 7):
        eng.pick_expiry = weekday_gate(n)
        for label, s in (
            ("baseline", Slot()),
            ("chosen", Slot(offset=-0.02, take_profit=0.9, target=45, lo=35, hi=50)),
        ):
            slots = tuple(replace(s, share=1 / n, delay=i) for i in range(n))
            for period, (x, y) in (("in", (START, IN_END)), ("out", (SPLIT, END))):
                # delay doubles as the slot's weekday; the run's own delay gate is a no-op
                # here because every slot is allowed from day 0 to day n-1 anyway.
                r = run(data, Rule(slots), x, y, taker=True)
                print(
                    f"  {label:8} n={n} {period:3} cagr {r.cagr:6.1%} dd {r.maxdd:6.1%} "
                    f"worst {r.worst_day:6.1%} opens {r.opens}"
                )
    eng.pick_expiry = original


if __name__ == "__main__":
    main()
