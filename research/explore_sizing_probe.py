"""Closer look at the move-cap family, in-sample only (2019-07..2022-12), taker fills.

uv run python research/explore_sizing_probe.py
"""

from __future__ import annotations

import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_sizing_engine import START, TUNE_END, by_year, load_market, simulate
from explore_sizing_search import SHAPES, line, scaled, solve_k


def move_loss(c, move, iv_bump=0.0):
    o, m = c.opening, c.market
    shocked = c.spot * ((1 - move) if o.put else (1 + move))
    left = (o.expiry - c.day).days - 1
    from ma_strike_backtest import bs
    from ma_strike_real_iv import implied_vol

    iv = (implied_vol(m.surface[c.day], left, o.strike, o.put) or 0.6) + iv_bump
    after = bs(shocked, o.strike, max(left, 0) / 365, iv, o.put) / shocked
    return max(after - c.premium, 0.005)


def main() -> None:
    market = load_market()
    shapes = {
        "constant": SHAPES["constant"],
        "loss15 (search)": SHAPES["15% move cap (1/loss15)"],
        "loss10": lambda c: 0.05 / move_loss(c, 0.10),
        "loss15 1 day later": lambda c: 0.08 / move_loss(c, 0.15),
        "loss20": lambda c: 0.12 / move_loss(c, 0.20),
        "loss15 iv+20pts": lambda c: 0.1 / move_loss(c, 0.15, 0.2),
        "loss25": lambda c: 0.18 / move_loss(c, 0.25),
    }
    for cap in (2.0, 3.0, 4.0, 6.0):
        import explore_sizing_search as s

        s.MAX_LEV = cap
        print(f"\n## leverage cap {cap}")
        for name, shape in shapes.items():
            for target in (-20.0, -30.0):
                k = solve_k(market, shape, target)
                r = simulate(market, START, TUNE_END, scaled(shape, k), True)
                years = " ".join(f"{y}:{v:6.1f}" for y, v in by_year(r["marks"]).items())
                print(line(f"{name} k={k:.2f}", r), years)

    s.MAX_LEV = 4.0
    print("\n## curve in k, constant vs loss15 (no solve)")
    for k in (0.5, 1.0, 1.5, 2.0, 2.5):
        a = simulate(market, START, TUNE_END, scaled(shapes["constant"], k), True)
        b = simulate(market, START, TUNE_END, scaled(shapes["loss15 (search)"], k), True)
        print(line(f"const {k}", a))
        print(line(f"loss15 {k}", b))
    levs = []
    simulate(
        market,
        START,
        TUNE_END,
        lambda c: (
            levs.append(0.08 / SHAPES["constant"](c) / 0.08 * shapes["loss15 (search)"](c)) or 1.0
        ),
    )
    q = statistics.quantiles(levs, n=10)
    print("\nloss15 shape deciles at opens:", [round(x, 2) for x in q])


if __name__ == "__main__":
    main()
