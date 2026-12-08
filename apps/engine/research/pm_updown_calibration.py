"""Are the Up/Down market's prices fair? Realised win rates against the prices paid.

    uv run python research/pm_updown_calibration.py

For each market and price band, one observation: the first taker buy printed in that band
between `FIRST_SEC` and `LAST_SEC` of the window (a taker sell of one side is a buy of the
other at one minus its price). Taking one per market keeps the observations independent;
prints inside a market all share its outcome. If prices are fair the win rate of a band
equals its mean price, and buying it loses the taker fee.
"""

from __future__ import annotations

import json
import math
import os
import pathlib

CACHE = pathlib.Path(os.environ.get("PM_CACHE") or pathlib.Path(__file__).parent / ".cache" / "pm")
FEE_RATE = 0.05
FIRST_SEC, LAST_SEC = 5, 235
BANDS = [(lo / 100, (lo + 10) / 100) for lo in range(5, 95, 10)]


def observations(first: int = FIRST_SEC, last: int = LAST_SEC):
    """(day, band index, price, won) for the first print of each band in each market."""
    out = []
    for path in sorted(CACHE.glob("*.json")):
        for market in json.loads(path.read_text())["markets"]:
            seen: set[int] = set()
            for t, index, side, price, _size in sorted(market["trades"]):
                if not first <= t <= last:
                    continue
                if side == "SELL":
                    index, price = 1 - index, 1 - price
                band = next((i for i, (lo, hi) in enumerate(BANDS) if lo <= price < hi), None)
                if band is None or band in seen:
                    continue
                seen.add(band)
                out.append((path.stem, band, price, (index == 0) == market["up_won"]))
    return out


def summary(rows) -> tuple[int, float, float, float, float]:
    """Count, mean price, win rate, return per dollar after the fee, and its t statistic."""
    returns = [(won / p) - 1 - FEE_RATE * (1 - p) for _, _, p, won in rows]
    n = len(rows)
    mean = sum(returns) / n
    spread = math.sqrt(sum((r - mean) ** 2 for r in returns) / max(n - 1, 1))
    wins = sum(won for *_, won in rows) / n
    return n, sum(p for _, _, p, _ in rows) / n, wins, mean, mean / (spread / math.sqrt(n))


def table(title: str, rows) -> None:
    print(f"\n## {title}\nband        n   price   won    gap   return   t")
    for i, (lo, hi) in enumerate(BANDS):
        part = [r for r in rows if r[1] == i]
        if len(part) < 30:
            continue
        n, price, wins, ret, t = summary(part)
        print(f"{lo:.2f}-{hi:.2f} {n:5} {price:7.3f} {wins:6.3f} {wins - price:+6.3f} "
              f"{ret * 100:+7.1f}% {t:+5.1f}")  # fmt: skip


def main() -> None:
    rows = observations()
    markets = sum(len(json.loads(p.read_text())["markets"]) for p in CACHE.glob("*.json"))
    print("markets", markets)
    table(f"All days, seconds {FIRST_SEC}-{LAST_SEC}", rows)
    table("First half of the window (5-120 s)", observations(5, 120))
    table("Second half of the window (121-235 s)", observations(121, 235))
    print("\n## Underdogs (price under 0.35) by day: n, price, won, return, t")
    for day in sorted({r[0] for r in rows}):
        part = [r for r in rows if r[0] == day and r[2] < 0.35]
        n, price, wins, ret, t = summary(part)
        print(f"{day} {n:5} {price:6.3f} {wins:6.3f} {ret * 100:+7.1f}% {t:+5.1f}")
    for name, keep in (("underdogs, price under 0.35", lambda p: p < 0.35),
                       ("favourites, price over 0.65", lambda p: p > 0.65)):  # fmt: skip
        n, price, wins, ret, t = summary([r for r in rows if keep(r[2])])
        print(f"\n{name}: n {n}, price {price:.3f}, won {wins:.3f}, "
              f"return {ret * 100:+.1f}% a dollar, t {t:+.1f}")  # fmt: skip


if __name__ == "__main__":
    main()
