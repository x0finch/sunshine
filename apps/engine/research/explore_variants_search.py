"""Stage 1: one change at a time against the 1x baseline, tuning period only.

Prints 2019-07-01 to 2022-12-31 results, filled at the mark and as a taker. Nothing
after 2022 is looked at here.

    uv run python research/explore_variants_search.py
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import replace

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_variants_engine import IN_END, START, Rule, Slot, fmt, load, run

TRIED = 0


def ladder(n: int, slot: Slot, step: int | None = None) -> tuple[Slot, ...]:
    step = step if step is not None else max(1, slot.target // n)
    return tuple(replace(slot, share=slot.share / n, delay=i * step) for i in range(n))


def families() -> dict[str, list[tuple[str, Rule]]]:
    base = Slot()
    out: dict[str, list[tuple[str, Rule]]] = {"baseline": [("baseline", Rule())]}
    out["offset, exit at strike, OTM only"] = [
        (f"off {o:+.0%}", Rule((replace(base, offset=o),)))
        for o in (-0.08, -0.06, -0.04, -0.03, -0.02, -0.01, 0.01, 0.02, 0.03, 0.05, 0.08)
    ]
    out["offset, ITM allowed, exit at entry average"] = [
        (f"off {o:+.0%}", Rule((replace(base, offset=o, itm_ok=True, exit="anchor"),)))
        for o in (-0.06, -0.04, -0.02, 0.0, 0.02, 0.04)
    ]
    out["strike from spot (not the average)"] = [
        (f"spot off {o:+.0%}", Rule((replace(base, offset=o, anchor="spot"),)))
        for o in (0.0, 0.02, 0.04, 0.06, 0.08, 0.10)
    ]
    out["window and trend kind"] = [
        (f"{k} {w}", Rule(window=w, kind=k))
        for k in ("sma", "ema")
        for w in (10, 15, 20, 30, 45, 60, 90)
    ]
    out["hysteresis band"] = [(f"band {b:.0%}", Rule(band=b)) for b in (0.01, 0.02, 0.03, 0.05)]
    out["tenor"] = [
        (f"tenor {t} ({lo}-{hi})", Rule((replace(base, target=t, lo=lo, hi=hi),)))
        for t, lo, hi in (
            (3, 2, 5),
            (5, 3, 7),
            (7, 4, 14),
            (10, 6, 14),
            (14, 8, 21),
            (21, 14, 28),
            (28, 21, 35),
            (35, 28, 42),
            (45, 35, 50),
        )
    ]
    out["ladder of staggered slots"] = [
        (f"ladder {n} x 1/{n}", Rule(ladder(n, base))) for n in (2, 3, 4, 7, 14)
    ]
    out["several expiries at once"] = [
        (
            "7+14+28",
            Rule(
                (
                    replace(base, target=7, lo=4, hi=10, share=1 / 3),
                    replace(base, share=1 / 3),
                    replace(base, target=28, lo=21, hi=35, share=1 / 3),
                )
            ),
        ),
        ("7+14", Rule((replace(base, target=7, lo=4, hi=10, share=0.5), replace(base, share=0.5)))),
        (
            "14+28",
            Rule((replace(base, share=0.5), replace(base, target=28, lo=21, hi=35, share=0.5))),
        ),
    ]
    out["take profit"] = [
        (f"tp {p:.0%}", Rule((replace(base, take_profit=p),))) for p in (0.5, 0.6, 0.7, 0.8, 0.9)
    ]
    out["exit rule"] = [
        ("exit on trend flip", Rule((replace(base, exit="trend"),))),
        ("hold to expiry", Rule((replace(base, exit="none"),))),
        *[
            (f"exit {b:.0%} beyond strike", Rule((replace(base, exit_buffer=b),)))
            for b in (0.01, 0.02, 0.03, 0.05)
        ],
        *[(f"wait {w}d after breach", Rule((replace(base, reopen_wait=w),))) for w in (1, 3)],
    ]
    out["both sides (total notional 1x)"] = [
        (
            f"trend 1/2 + counter 1/2 at spot+{o:.0%}",
            Rule(
                (replace(base, share=0.5), Slot(side="counter", anchor="spot", offset=o, share=0.5))
            ),
        )
        for o in (0.0, 0.03, 0.05, 0.08, 0.12)
    ]
    return out


def main() -> None:
    global TRIED
    data = load()
    for family, rules in families().items():
        print(f"\n## {family}")
        for name, rule in rules:
            TRIED += 1
            m = run(data, rule, START, IN_END)
            t = run(data, rule, START, IN_END, taker=True)
            print(
                f"{name:40} mark {fmt(m)}  | taker cagr {t.cagr * 100:5.1f}% "
                f"dd {t.maxdd * 100:6.1f}%"
            )
    print(f"\nvariants tried: {TRIED}")


if __name__ == "__main__":
    main()
