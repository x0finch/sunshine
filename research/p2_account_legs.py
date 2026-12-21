"""Scheme 6, the improved rule and the live rule in the corrected account of p2_account.py.

Each rule runs at all 24 check hours, alone and as the MA30 leg of P2 at full size, paying
OKX's spread. The other two legs keep their hours.

Result: in P2 the improved rule beats scheme 6 over the whole period (34.5% / -17.3% against
28.1% / -24.1%, better at all 24 hours), but that lead is from before 2023. Since then they
tie on return (31.4% against 30.4%) and the improved rule draws down slightly more.

    uv run --with numpy python research/p2_account_legs.py
"""

from __future__ import annotations

import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import p2_account as account
from ma30_drawdown_check import FITTED, LIVE
from p1p2_replicate import Market
from p1p2_three_ways import IMPROVED

RULES = {"scheme 6": FITTED, "improved": IMPROVED, "live": LIVE}
SCALES = {"alone": (1, 0, 0), "in P2": account.FULL}


def job(args):
    rule, scale, hour = args
    value = account.run(M, SIGNALS, account.okx, scale=SCALES[scale], hour=hour, rule=RULES[rule])
    return account.result(value)


def main() -> None:
    global M, SIGNALS
    M = Market()
    SIGNALS = account.signals_at(M, 9)
    jobs = [(r, s, h) for s in SCALES for r in RULES for h in range(24)]
    with Pool(4) as pool:
        table = np.array(pool.map(job, jobs, chunksize=6)).reshape(2, 3, 24, 6)
    print(f"a year % / max drawdown %\n{'':36}2020-02..2022 | 2023..2026-12 | whole")
    for i, scale in enumerate(SCALES):
        for j, rule in enumerate(RULES):
            account.show(f"{scale}, {rule}, median hour", np.median(table[i, j], 0))
            account.show("    at 00:00", table[i, j, 0])
            account.show("    at 09:00", table[i, j, 9])
        wins = (table[i, 1] > table[i, 0]).sum(0)
        print("  hours where improved beats scheme 6 (return, drawdown per period):", wins)


if __name__ == "__main__":
    main()
