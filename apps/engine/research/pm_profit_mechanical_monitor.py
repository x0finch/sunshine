"""Repeat the full scan and a rewards snapshot for a while, to see what persists.

    uv run python research/pm_profit_mechanical_monitor.py MINUTES [CYCLE_MINUTES]

Each cycle writes scan_<unix>.json and rewards_snap_<unix>.json under the cache.
"""

from __future__ import annotations

import sys
import time

import pm_profit_mechanical_rewards as rewards
import pm_profit_mechanical_scan as scan

if __name__ == "__main__":
    minutes = float(sys.argv[1])
    cycle = float(sys.argv[2]) if len(sys.argv) > 2 else 6.0
    stop = time.time() + minutes * 60
    while time.time() < stop:
        t0 = time.time()
        try:
            s = scan.run(refresh=False)
            print(
                s["ts"],
                "arb_yes+",
                sum(a["yes"]["profit"] > 0 for a in s["arbs"]),
                "ladder",
                len(s["ladder_violations"]),
                "bonds",
                len(s["bonds"]),
                flush=True,
            )
            rewards.snapshot()
        except Exception as e:
            print("cycle failed:", repr(e), flush=True)
        time.sleep(max(0.0, cycle * 60 - (time.time() - t0)))
