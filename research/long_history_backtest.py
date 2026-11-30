"""The service's daily rule over the reference author's full period, 2019-07 on.

Same method and caveats as `service_rule_backtest.py`. Early years trade thinly, so
fewer contracts count as listed and more days are skipped.

    uv run python research/long_history_backtest.py
"""

from __future__ import annotations

import datetime as dt
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from service_rule_backtest import hourly_spot, load_day, params, run

FIRST, START, END = dt.date(2019, 5, 20), dt.date(2019, 7, 1), dt.date(2026, 11, 28)
SECOND_CHECK = {12}  # 21:00 UTC, twelve hours after the daily check
KEEP = ("cagr%", "maxdd%", "intraday_dd%", "worst_day%", "opened", "breach", "emergency",
        "skip_days")  # fmt: skip


def main() -> None:
    data = {}
    for i in range((END - FIRST).days + 1):
        day = FIRST + dt.timedelta(days=i)
        loaded = load_day(day) or data.get(day - dt.timedelta(days=1))
        if loaded:
            data[day] = loaded
    hourly = hourly_spot(FIRST, END)

    cases = {
        "14d daily": dict(p=params(8, 21, 14)),
        "14d daily + 15% stop": dict(p=params(8, 21, 14), stop=0.15),
        "14d + 21:00, reopen now": dict(p=params(8, 21, 14), check="reopen_now"),
        "14d + 21:00, reopen 09:00": dict(p=params(8, 21, 14), check="reopen_next"),
        "7d daily": dict(p=params(4, 14, 7)),
        "7d + 21:00, reopen now": dict(p=params(4, 14, 7), check="reopen_now"),
        "14d daily 2x + 15% stop": dict(p=params(8, 21, 14, "2.0"), stop=0.15),
    }

    def case(spec, start, end, trace=None):
        hours = SECOND_CHECK if spec.get("check") else None
        return run(data, start, end, spec["p"], hourly, spec.get("check"), spec.get("stop"),
                   check_hours=hours, trace=trace)  # fmt: skip

    print("## Whole period", START, "to", END)
    traces = {}
    for name, spec in cases.items():
        traces[name] = []
        result = case(spec, START, END, traces[name])
        print(f"{name:28}", {k: result[k] for k in KEEP})

    print("\n## By calendar year, each starting flat (pnl% | maxdd%)")
    years = range(START.year, END.year + 1)
    print(f"{'':28}" + "".join(f"{y:>14}" for y in years))
    for name, spec in cases.items():
        cells = []
        for y in years:
            a, b = max(START, dt.date(y, 1, 1)), min(END, dt.date(y, 12, 31))
            r = case(spec, a, b)
            cells.append(f"{r['pnl'] * 100:6.1f}|{r['maxdd%']:6.1f}")
        print(f"{name:28}" + "".join(f"{c:>14}" for c in cells))

    for title, a, b in (
        ("March 2020", dt.date(2020, 2, 20), dt.date(2020, 3, 20)),
        ("Early 2023", dt.date(2023, 1, 1), dt.date(2023, 3, 31)),
    ):
        print(f"\n## {title}, 14d daily: day, spot, equity, held")
        for day, spot, mark, held in traces["14d daily"]:
            if a <= day <= b:
                print(day, f"{spot:9.0f} {mark:7.4f}", held)


if __name__ == "__main__":
    main()
