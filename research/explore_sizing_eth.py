"""Independent check on ETH (Deribit ETH options, 2023-12..2026-11, coin-margined).

Shapes and their form come from the BTC work; only the overall scale k is solved here so
each scheme's ETH drawdown equals that of constant 1x (and of constant 1.5x). Contracts
are those that traded in the hour after 09:00 (no ETH instrument history is cached), so
absolute returns are understated; the comparison is relative. Taker cost is BTC's.

    uv run python research/explore_sizing_eth.py
"""

from __future__ import annotations

import os

os.environ["BACKTEST_CCY"] = "ETH"

import datetime as dt
import pathlib
import pickle
import sys
from decimal import Decimal

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_sizing_engine import ONE_DAY, STORE, Market, Opening, simulate
from ma_strike_real_iv import implied_vol
from service_rule_backtest import load_day, params

from arb.core.decision import Action, decide
from arb.core.types import DailyPrice, OptionKind

FIRST, START, END = dt.date(2023, 10, 20), dt.date(2023, 12, 1), dt.date(2026, 11, 24)


def load_eth() -> Market:
    path = STORE / "market_eth.pkl"
    if path.exists():
        spot, surface, raw, atm, crossing = pickle.loads(path.read_bytes())
        return Market(
            spot, surface, {d: Opening(*o) if o else None for d, o in raw.items()}, atm, crossing
        )
    traded = {}
    for i in range((END - FIRST).days + 1):
        day = FIRST + dt.timedelta(days=i)
        loaded = load_day(day) or traded.get(day - ONE_DAY)
        if loaded:
            traded[day] = loaded
    spot = {d: v[0] for d, v in traded.items()}
    surface = {d: v[1] for d, v in traded.items()}
    raw, history = {}, []
    for day in sorted(traded):
        s, _surf, quotes, _ = traded[day]
        history = [*history[-40:], DailyPrice(day, Decimal(str(s)))]
        d = decide(day, history, None, quotes, Decimal(100), params(8, 21, 14, "1.0"))
        raw[day] = (
            (
                d.contract.expiry.date(),
                float(d.contract.strike),
                d.contract.kind is OptionKind.PUT,
                float(d.signal.moving_average),
            )
            if d.action is Action.OPEN
            else None
        )
    atm = {d: implied_vol(surface[d], 14, spot[d], True) for d in spot}
    # ETH trade rows carry no mark or side; BTC's measured crossing cost stands in.
    crossing = pickle.loads((STORE / "market.pkl").read_bytes())[4]
    path.write_bytes(pickle.dumps((spot, surface, raw, atm, crossing)))
    return Market(
        spot, surface, {d: Opening(*o) if o else None for d, o in raw.items()}, atm, crossing
    )


def main() -> None:
    from explore_sizing_engine import by_year
    from explore_sizing_search import iv, loss15, rv, scaled, solve_k

    market = load_eth()
    shapes = {
        "constant": lambda c: 1.0,
        "A move cap": lambda c: 0.08 / loss15(c),
        "B move cap x IV/RV30": lambda c: 0.08 / loss15(c) * iv(c) / rv(c, 30),
        "IV/RV30": lambda c: iv(c) / rv(c, 30),
        "(IV/RV30)^2": lambda c: (iv(c) / rv(c, 30)) ** 2,
        "(IV/RV60)^2": lambda c: (iv(c) / rv(c, 60)) ** 2,
    }
    for lev in (1.0, 1.5):
        for taker in (False, True):
            target = simulate(market, START, END, lambda c, lev=lev: lev, taker)["maxdd"]
            print(
                f"\n## ETH {START}..{END}, {'taker' if taker else 'mark'}, dd "
                f"matched to constant {lev}x ({target:.1f}%)"
            )
            for name, shape in shapes.items():
                k = solve_k(market, shape, target, taker, START, END)
                r = simulate(market, START, END, scaled(shape, k), taker)
                years = " ".join(f"{y % 100}:{v:6.1f}" for y, v in by_year(r["marks"]).items())
                print(
                    f"  {name:22} k={k:.2f} cagr {r['cagr']:6.1f} dd "
                    f"{r['maxdd']:6.1f} worst {r['worst']:6.1f} avgL "
                    f"{r['avg_lev']:4.2f} maxL {r['max_lev']:4.2f} | {years}"
                )


if __name__ == "__main__":
    main()
