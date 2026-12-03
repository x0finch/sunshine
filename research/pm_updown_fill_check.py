"""Would the sandbox's paper fills have been there for a real order?

    curl -s -H "Authorization: $FLY_READONLY_TOKEN" \\
        https://api.fly.io/api/v1/apps/sunshine-sandbox/logs > logs.json
    uv run python research/pm_updown_fill_check.py logs.json

For every paper fill in the app's log it loads the market's real trades (the framework's
public loader) and looks at the seconds around the fill. A real taker buying our side at or
under our price in that moment shows the offer was there and somebody got it; a real buy
only above our limit shows the price had already moved; no print at all proves nothing
either way, since an offer nobody took leaves no trace.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import pathlib
import re
import sys

from nautilus_trader.adapters.polymarket import PolymarketDataLoader
from nautilus_trader.model import AggressorSide

NANOS = 1_000_000_000
SIDES = {"UP": 0, "DOWN": 1}
BEFORE_SECS, AFTER_SECS = 1.0, 3.0
ANSI = re.compile(r"\x1b\[[0-9;]*m")


def events(path: pathlib.Path) -> list[dict]:
    out = []
    for row in json.loads(path.read_text())["data"]:
        message = ANSI.sub("", row["attributes"]["message"])
        at = message.find("pm_updown {")
        if at < 0:
            continue
        event = json.loads(message[at + len("pm_updown ") :])
        stamp = row["attributes"]["timestamp"][:26].rstrip("Z")
        event["at"] = dt.datetime.fromisoformat(stamp).replace(tzinfo=dt.UTC).timestamp()
        out.append(event)
    return out


async def buys(window: int, side: int) -> list[tuple[float, float, float]]:
    """(time, price, size) of every real taker purchase of `side` in the market."""
    slug = f"btc-updown-5m-{window}"
    out = []
    for index in (0, 1):
        loader = await PolymarketDataLoader.from_market_slug(slug, token_index=index)
        for tick in await loader.load_trades():
            bought = tick.aggressor_side == AggressorSide.BUY
            price, size = float(tick.price), float(tick.size)
            if index == side and bought:
                out.append((tick.ts_event / NANOS, price, size))
            elif index != side and not bought:
                # Selling the other side to a resting bid is buying ours at the complement.
                out.append((tick.ts_event / NANOS, 1 - price, size))
    return sorted(out)


async def main(path: pathlib.Path) -> None:
    log = events(path)
    limits = {e["id"]: e["limit"] for e in log if e["event"] == "order"}
    settled = {e["window"]: e for e in log if e["event"] == "settled"}
    tally = {"taken at our price or better": [], "taken only above our limit": [], "no print": []}
    for fill in (e for e in log if e["event"] == "fill"):
        window, price = fill["window"], fill["price"]
        limit = limits.get(fill["id"], price)
        prints = await buys(window, SIDES[fill["outcome"]])
        near = [p for p in prints if fill["at"] - BEFORE_SECS <= p[0] <= fill["at"] + AFTER_SECS]
        if any(p[1] <= price + 1e-9 for p in near):
            verdict = "taken at our price or better"
        elif near and all(p[1] > limit + 1e-9 for p in near):
            verdict = "taken only above our limit"
        elif near:
            verdict = "taken at our price or better" if min(p[1] for p in near) <= limit else ""
            verdict = verdict or "taken only above our limit"
        else:
            verdict = "no print"
        result = settled.get(window)
        pnl = result["pnl"] if result else None
        tally[verdict].append(pnl)
        seen = f"{min(p[1] for p in near):.2f}-{max(p[1] for p in near):.2f}" if near else "-"
        size = sum(p[2] for p in near if p[1] <= limit + 1e-9)
        print(
            f"{window} {fill['outcome']:4} paper {price:.2f} limit {limit:.2f} "
            f"real buys nearby {len(near):3} at {seen:9} size within limit {size:8.1f} "
            f"pnl {pnl if pnl is None else round(pnl, 2)!s:>6}  {verdict}"
        )
    print()
    for verdict, results in tally.items():
        known = [r for r in results if r is not None]
        print(f"{verdict:30} fills {len(results):3}  settled pnl {sum(known):+8.2f}")


if __name__ == "__main__":
    asyncio.run(main(pathlib.Path(sys.argv[1])))
