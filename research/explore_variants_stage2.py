"""Stage 2: the single changes again, each spread over a seven-slot ladder.

Stage 1 showed that a single-slot result moves several points with nothing but the day
the first position happened to open (a 2-slot ladder of the baseline differs from the
baseline itself). Seven slots, each 1/7 of the notional and starting on a different
day, average that luck away, so a change that still helps here helps for a reason.
Also prints, for single-slot rules, the spread of results over 14 start days.
Tuning period only.

    uv run python research/explore_variants_stage2.py
"""

from __future__ import annotations

import datetime as dt
import pathlib
import statistics
import sys
from dataclasses import replace

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_variants_engine import IN_END, START, Rule, Slot, load, run

N = 7
TRIED = 0


def lad(slot: Slot, n: int = N) -> tuple[Slot, ...]:
    step = max(1, slot.target // n)
    return tuple(replace(slot, share=slot.share / n, delay=i * step) for i in range(n))


def phases(data, rule: Rule, n: int = 14):
    out = []
    for k in range(n):
        r = run(data, rule, START + dt.timedelta(days=k), IN_END)
        out.append(r.cagr * 100)
    return statistics.median(out), min(out), max(out)


def line(data, name, rule, show_phase=False):
    global TRIED
    TRIED += 1
    m = run(data, rule, START, IN_END)
    t = run(data, rule, START, IN_END, taker=True)
    extra = ""
    if show_phase:
        med, lo, hi = phases(
            data, replace(rule, slots=(replace(rule.slots[0], share=1.0, delay=0),))
        )
        extra = f" | 1-slot by start day: median {med:5.1f} [{lo:5.1f}, {hi:5.1f}]"
    print(
        f"{name:34} mark {m.cagr * 100:5.1f}% dd {m.maxdd * 100:6.1f}% "
        f"worst {m.worst_day * 100:6.1f}%"
        f" opens {m.opens:5} delta {m.delta:.2f} | taker "
        f"{t.cagr * 100:5.1f}% dd {t.maxdd * 100:6.1f}%" + extra
    )


def main() -> None:
    data = load()
    b = Slot()
    print("## baseline")
    line(data, "baseline ladder", Rule(lad(b)), True)
    print("\n## strike offset (OTM only, exit at strike)")
    for o in (-0.08, -0.05, -0.04, -0.03, -0.02, -0.01, 0.01, 0.02, 0.04):
        line(data, f"off {o:+.0%}", Rule(lad(replace(b, offset=o))), True)
    print("\n## strike from spot")
    for o in (0.0, 0.02, 0.04, 0.06):
        line(data, f"spot off {o:+.0%}", Rule(lad(replace(b, anchor="spot", offset=o))), True)
    print("\n## ITM allowed, exit at entry average")
    for o in (-0.04, -0.02, 0.0):
        line(data, f"itm off {o:+.0%}", Rule(lad(replace(b, offset=o, itm_ok=True, exit="anchor"))))
    print("\n## window / kind")
    for k in ("sma", "ema"):
        for w in (10, 15, 20, 30, 45, 60, 90):
            line(data, f"{k} {w}", Rule(lad(b), window=w, kind=k), True)
    print("\n## band")
    for band in (0.01, 0.03):
        line(data, f"band {band:.0%}", Rule(lad(b), band=band))
    print("\n## tenor")
    for t, lo, hi in (
        (3, 2, 5),
        (7, 4, 14),
        (10, 6, 14),
        (21, 14, 28),
        (28, 21, 35),
        (35, 28, 42),
        (45, 35, 50),
    ):
        line(data, f"tenor {t}", Rule(lad(replace(b, target=t, lo=lo, hi=hi))), True)
    print("\n## take profit")
    for p in (0.5, 0.6, 0.7, 0.8, 0.9):
        line(data, f"tp {p:.0%}", Rule(lad(replace(b, take_profit=p))), True)
    print("\n## exit buffer / wait")
    for x in (0.01, 0.02, 0.03):
        line(data, f"exit {x:.0%} beyond", Rule(lad(replace(b, exit_buffer=x))), True)
    line(data, "exit on trend flip", Rule(lad(replace(b, exit="trend"))), True)
    print(f"\nvariants tried here: {TRIED}")


if __name__ == "__main__":
    main()
