"""Stage 4: the chosen variant, frozen, on the held-out period and the whole period.

The rule was chosen on 2019-07-01 to 2022-12-31 (stages 1-3) as the middle of the
cluster that was good at every neighbouring value there: 30-day average unchanged,
strike target 2% of the average toward spot (still out of the money), 45-day tenor
(35-50), buy back once 90% of the premium is earned, seven staggered slots.

Also shown, for honesty: the best in-sample combination (not chosen, because its window
was not stable), each change alone, the baseline at the leverage that matches the
chosen rule's average entry delta, local sensitivity around the choice (tuning period
only), and a stress with a minimum half-spread per traded leg.

    uv run python research/explore_variants_final.py
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import replace

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_variants_engine import END, IN_END, SPLIT, START, Rule, Slot, load, run
from explore_variants_stage2 import lad

CHOSEN = Slot(offset=-0.02, take_profit=0.9, target=45, lo=35, hi=50)
PERIODS = {
    "in 2019-07..2022": (START, IN_END),
    "out 2023..2026-11": (SPLIT, END),
    "whole": (START, END),
}


def candidates() -> dict[str, Rule]:
    return {
        "baseline (1 slot, 1x)": Rule(),
        "baseline 1.25x (delta-matched)": Rule(leverage=1.25),
        "baseline 2x": Rule(leverage=2.0),
        "CHOSEN: off-2% tp90% t45, 7 slots": Rule(lad(CHOSEN)),
        "chosen, 1 slot": Rule((CHOSEN,)),
        "best in-sample: w20 off-2% tp70% t45": Rule(
            lad(replace(CHOSEN, take_profit=0.7)), window=20
        ),
        "only off-2%": Rule(lad(Slot(offset=-0.02))),
        "only tp90%": Rule(lad(Slot(take_profit=0.9))),
        "only t45": Rule(lad(Slot(target=45, lo=35, hi=50))),
        "t45 + tp90% (no offset)": Rule(lad(replace(CHOSEN, offset=0.0))),
    }


def cell(r) -> str:
    return (
        f"{r.cagr * 100:5.1f}% dd {r.maxdd * 100:6.1f}% wd {r.worst_day * 100:5.1f}% n {r.opens:4}"
    )


def main() -> None:
    data = load()
    print("## Results: filled at mark | filled as taker (cagr, max drawdown, worst day, opens)")
    for name, rule in candidates().items():
        print(f"\n{name}")
        for label, (a, b) in PERIODS.items():
            m, t = run(data, rule, a, b), run(data, rule, a, b, taker=True)
            print(f"  {label:18} mark {cell(m)} | taker {cell(t)}  delta {m.delta:.2f}")
        m, t = run(data, rule, START, END), run(data, rule, START, END, taker=True)
        print("  by year, mark :", " ".join(f"{y}:{v * 100:6.1f}" for y, v in m.yearly.items()))
        print("  by year, taker:", " ".join(f"{y}:{v * 100:6.1f}" for y, v in t.yearly.items()))

    print("\n## Stress: minimum half-spread per traded leg, taker, chosen rule")
    for floor in (0.0, 0.0002, 0.0005, 0.001):
        for label, (a, b) in PERIODS.items():
            r = run(data, Rule(lad(CHOSEN)), a, b, taker=True, floor=floor)
            print(f"  floor {floor:.4f} {label:18} {cell(r)}")

    print("\n## Local sensitivity, tuning period, taker (not used to choose)")
    tweaks = {
        "tp 80%": replace(CHOSEN, take_profit=0.8),
        "tp 95%": replace(CHOSEN, take_profit=0.95),
        "tenor 35 (28-42)": replace(CHOSEN, target=35, lo=28, hi=42),
        "tenor 40 (32-48)": replace(CHOSEN, target=40, lo=32, hi=48),
        "off -1%": replace(CHOSEN, offset=-0.01),
        "off -3%": replace(CHOSEN, offset=-0.03),
    }
    for name, slot in tweaks.items():
        r = run(data, Rule(lad(slot)), START, IN_END, taker=True)
        o = run(data, Rule(lad(slot)), SPLIT, END, taker=True)
        print(f"  {name:18} in {cell(r)} | out {cell(o)}")
    for w in (25, 35, 40):
        r = run(data, Rule(lad(CHOSEN), window=w), START, IN_END, taker=True)
        o = run(data, Rule(lad(CHOSEN), window=w), SPLIT, END, taker=True)
        print(f"  window {w:<11} in {cell(r)} | out {cell(o)}")


if __name__ == "__main__":
    main()
