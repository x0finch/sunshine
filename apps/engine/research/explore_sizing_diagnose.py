"""Which conditions at the open precede bad rounds? 1x, filled at mark, tuning period only.

uv run python research/explore_sizing_diagnose.py
"""

from __future__ import annotations

import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_sizing_engine import (
    ONE_DAY,
    START,
    TUNE_END,
    Ctx,
    load_market,
    realized,
    simulate,
)


def features(ctx: Ctx) -> dict[str, float]:
    m, d, o, s = ctx.market, ctx.day, ctx.opening, ctx.spot
    iv = m.atm_iv.get(d) or 0.6
    rv14 = realized(m, d, 14) or iv
    rv30 = realized(m, d, 30) or iv
    dist = abs(o.strike / s - 1)
    left = (o.expiry - d).days
    # Loss per BTC notional from a 15% move toward the strike, at today's surface.
    shocked = s * (0.85 if o.put else 1.15)
    loss15 = m.value(d, o.expiry, o.strike, o.put, shocked) - ctx.premium
    s7 = m.spot.get(d - 7 * ONE_DAY, s)
    return {
        "iv": iv,
        "rv14": rv14,
        "iv/rv30": iv / rv30,
        "dist": dist,
        "sma_gap": abs(s / o.sma - 1),
        "prem": ctx.premium,
        "prem/dist": ctx.premium / max(dist, 0.002),
        "loss15": loss15,
        "put": float(o.put),
        "ret7_toward": (s / s7 - 1) * (-1 if o.put else 1),
        "after_breach": float(ctx.last_close == "breach"),
        "tenor": left,
    }


def main() -> None:
    market = load_market()
    rows: list[dict] = []

    def lev(ctx):
        rows.append(features(ctx) | {"day": ctx.day, "eq": ctx.equity})
        return 1.0

    trace: list = []
    simulate(market, START, TUNE_END, lev, trace=trace)
    # Round outcome: equity change from the open's equity to the next open's equity.
    marks = {d: m for d, _s, m, _h in trace}
    for a, b in zip(rows, [*rows[1:], None], strict=True):
        end = b["day"] - ONE_DAY if b else TUNE_END
        start_mark = marks.get(a["day"] - ONE_DAY, 1.0)
        a["ret"] = marks[end] / start_mark - 1
        a["worst"] = min(
            marks[a["day"] + i * ONE_DAY] / marks[a["day"] + (i - 1) * ONE_DAY] - 1
            for i in range(0, (end - a["day"]).days + 1)
            if a["day"] + (i - 1) * ONE_DAY in marks
        )
    print(f"{len(rows)} opens in tuning period")
    for key in rows[0]:
        if key in ("day", "eq", "ret", "worst"):
            continue
        ordered = sorted(rows, key=lambda r: r[key])
        q = len(ordered) // 4
        cells = []
        for part in (ordered[:q], ordered[q : 2 * q], ordered[2 * q : 3 * q], ordered[3 * q :]):
            rets = [r["ret"] for r in part]
            cells.append(
                f"[{part[0][key]:.3g}..{part[-1][key]:.3g}] mean {statistics.mean(rets) * 100:5.2f}"
                f" sd {statistics.pstdev(rets) * 100:5.2f} worst "
                f"{min(r['worst'] for r in part) * 100:5.1f}"
            )
        print(f"\n{key}")
        for c in cells:
            print("   ", c)


if __name__ == "__main__":
    main()
