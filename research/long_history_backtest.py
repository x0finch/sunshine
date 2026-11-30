"""The service's daily rule over the reference author's full period, 2019-07 on.

Same method and caveats as `service_rule_backtest.py`, run twice: on the contracts that
traded in the hour after the check, and with every weekly strike quoted. The first
understates what the venue lists, badly in the thin early years; the second prices
untraded strikes at the nearest traded volatility. The truth lies between, nearer the
second.

    uv run python research/long_history_backtest.py
"""

from __future__ import annotations

import datetime as dt
import itertools
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from service_rule_backtest import hourly_spot, load_day, params, run, with_full_grid

FIRST, START, END = dt.date(2019, 5, 20), dt.date(2019, 7, 1), dt.date(2026, 11, 28)
SECOND_CHECK = {12}  # 21:00 UTC, twelve hours after the daily check
ADVERSE_MOVE = 0.05
KEEP = ("cagr%", "maxdd%", "intraday_dd%", "worst_day%", "opened", "breach", "emergency",
        "strike_gap%")  # fmt: skip
CASES = {
    "14d daily": dict(p=params(8, 21, 14)),
    "14d daily + 15% stop": dict(p=params(8, 21, 14), stop=0.15),
    "14d + 21:00, reopen now": dict(p=params(8, 21, 14), check="reopen_now"),
    "14d + 21:00, reopen 09:00": dict(p=params(8, 21, 14), check="reopen_next"),
    "7d daily": dict(p=params(4, 14, 7)),
    "7d + 21:00, reopen now": dict(p=params(4, 14, 7), check="reopen_now"),
    "14d daily 2x + 15% stop": dict(p=params(8, 21, 14, "2.0"), stop=0.15),
}


def report(title: str, data, hourly) -> list:
    def case(spec, start, end, trace=None):
        hours = SECOND_CHECK if spec.get("check") else None
        return run(data, start, end, spec["p"], hourly, spec.get("check"), spec.get("stop"),
                   check_hours=hours, trace=trace)  # fmt: skip

    print(f"\n# {title}\n\n## Whole period {START} to {END}")
    base: list = []
    for name, spec in CASES.items():
        result = case(spec, START, END, base if name == "14d daily" else None)
        print(f"{name:28}", {k: result[k] for k in KEEP})

    print("\n## By calendar year, each starting flat (pnl% | maxdd%)")
    years = range(START.year, END.year + 1)
    print(f"{'':28}" + "".join(f"{y:>14}" for y in years))
    for name, spec in CASES.items():
        cells = []
        for y in years:
            r = case(spec, max(START, dt.date(y, 1, 1)), min(END, dt.date(y, 12, 31)))
            cells.append(f"{r['pnl'] * 100:6.1f}|{r['maxdd%']:6.1f}")
        print(f"{name:28}" + "".join(f"{c:>14}" for c in cells))
    return base


def against(held: str | None, move: float) -> bool:
    """Whether spot moved toward the strike of the option held into the day."""
    return held is not None and (move < 0) == held.split(".")[0].endswith("-P")


def where_the_losses_are(trace) -> None:
    """Split the daily results of `14d daily` by what spot did to the held option."""
    groups = {"adverse move over 5%": [], "adverse move under 5%": [], "favourable move": []}
    days = []
    for before, after in itertools.pairwise(trace):
        move, result = after[1] / before[1] - 1, after[2] / before[2] - 1
        days.append((result, after[0], move, before[3]))
        if not against(before[3], move):
            groups["favourable move"].append(result)
        elif abs(move) > ADVERSE_MOVE:
            groups["adverse move over 5%"].append(result)
        else:
            groups["adverse move under 5%"].append(result)
    print("\n## 14d daily: days by spot move against the held option (count, summed result %)")
    for name, results in groups.items():
        print(f"{name:24} {len(results):5} {sum(results) * 100:8.1f}")
    print("\n## 14d daily: ten worst days (result %, day, spot move %, held)")
    for result, day, move, held in sorted(days)[:10]:
        print(f"{result * 100:6.1f} {day} {move * 100:6.1f} {held}")

    print("\n## 14d daily: March 2020 (day, spot, equity, held)")
    for day, spot, mark, held in trace:
        if dt.date(2020, 2, 24) <= day <= dt.date(2020, 3, 16):
            print(day, f"{spot:9.0f} {mark:7.4f}", held)


def main() -> None:
    traded = {}
    for i in range((END - FIRST).days + 1):
        day = FIRST + dt.timedelta(days=i)
        loaded = load_day(day) or traded.get(day - dt.timedelta(days=1))
        if loaded:
            traded[day] = loaded
    hourly = hourly_spot(FIRST, END)
    report("Contracts that traded in the hour", traded, hourly)
    where_the_losses_are(report("Every weekly strike quoted", with_full_grid(traded), hourly))


if __name__ == "__main__":
    main()
