"""The live MA30 rule with scheme 6's features added one at a time, 14 days kept.

Every variant runs at all 24 check hours with the measured spread; the table shows the
median hour in each period and in how many hours the variant beats the plain rule. The
hours share one price history, so 24 of 24 is far weaker evidence than it sounds.

Result: hourly stop and all filters together halve the drawdown (-12.0% against -23.1% on
the whole period, smaller in both parts) and earn more overall (17.0% against 12.3% a
year), all of it before 2023; since then they earn a little less (7.1% against 9.0%), and
at the live 09:00 much less (8.3% against 17.5%). No single feature does this alone:
the filters cut the 2021 drawdown (-17% to -12%) and the hourly stop the 2022 one (-20% to
-12%). So the halving rests on two episodes, and other years barely change. The
filters come from a rule fitted on the same years, so this still needs a forward test.

    uv run --with numpy python research/ma30_improve_live.py
"""

from __future__ import annotations

import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import ma30_drawdown_check as check
from ma30_drawdown_check import CUT, LIVE, score
from p1p2_replicate import Market

HOURLY = dict(hourly_stop=True)
VARIANTS = {
    "live": {},
    "hourly stop": HOURLY,
    "skip within 0.5%": dict(near=0.005),
    "skip within 1%": dict(near=0.01),
    "skip within 2%": dict(near=0.02),
    "skip within 3%": dict(near=0.03),
    "skip beyond 10%": dict(far=0.1),
    "skip beyond 15%": dict(far=0.15),
    "skip beyond 20%": dict(far=0.2),
    "premium over 0.2%": dict(least=0.002),
    "within 1% + beyond 20%": dict(near=0.01, far=0.2),
    "within 1% + beyond 15%": dict(near=0.01, far=0.15),
    "within 2% + beyond 20%": dict(near=0.02, far=0.2),
    "within 2% + beyond 15%": dict(near=0.02, far=0.15),
    "all scheme 6 filters": dict(near=0.01, far=0.2, least=0.002),
    "hourly stop + all filters": HOURLY | dict(near=0.01, far=0.2, least=0.002),
}
PERIODS = {
    "2020-22": slice(None, CUT),
    "2023-26": slice(CUT, None),
    "whole": slice(None),
}


def main() -> None:
    check.SPREAD, check.MARKET = check.measure(), Market()
    jobs = [
        (LIVE | dict(hour=h, average_hour=h) | extra, 1, 0)
        for extra in VARIANTS.values()
        for h in range(24)
    ]
    with Pool(4) as pool:
        runs = pool.map(check.run, jobs, chunksize=12)
    table = {
        period: np.array([score(r[cut]) for r in runs]).reshape(len(VARIANTS), 24, 3)
        for period, cut in PERIODS.items()
    }
    print("\nmedian hour: a year % / max drawdown % (hours better on return, on drawdown)")
    print(f"{'':28}" + "".join(f"{p:>28}" for p in PERIODS) + f"{'09:00, 2023-26':>20}")
    for i, name in enumerate(VARIANTS):
        cells = ""
        for s in table.values():
            wins = (s[i] > s[0]).sum(0)
            middle = np.median(s[i], 0)
            cells += f"{middle[0]:10.1f} /{middle[1]:6.1f} ({wins[0]:2},{wins[1]:2})"
        nine = table["2023-26"][i, 9]
        print(f"{name:28}{cells}{nine[0]:12.1f} /{nine[1]:6.1f}")


if __name__ == "__main__":
    main()
