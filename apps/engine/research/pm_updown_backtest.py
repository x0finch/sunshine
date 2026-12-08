"""Backtest of the Up/Down entry rule on cached Polymarket trades and 1s spot.

    python research/pm_updown_fetch.py 7
    uv run python research/pm_updown_backtest.py

It runs the live rule (`arb.core.updown`) second by second. There is no historical order
book, so asks are inferred from prints: a taker buy at price p in second t shows the ask
was p then. A signal at second t (using spot known up to t-1) sends an order that arrives
`latency` seconds later and fills only if a taker buy printed at or below our limit in
that second; otherwise it is a miss. One trade per market, fixed dollar stake, held to
resolution, real resolved outcome.

The first days tune the parameters; the last days, never looked at while tuning, judge
them.
"""

from __future__ import annotations

import itertools
import json
import math
import os
import pathlib
import sys
from dataclasses import replace

from arb.core.updown import (
    Outcome,
    UpDownParams,
    choose,
    fair_up_probability,
    settle,
    volatility,
)

CACHE = pathlib.Path(os.environ.get("PM_CACHE") or pathlib.Path(__file__).parent / ".cache" / "pm")
WINDOW, AVERAGE = 300, 60
STAKE = 5.0
FEE_RATE = 0.05
VOL_WINDOWS = (120, 300, 900)
BASE = UpDownParams(WINDOW, AVERAGE, 0.05, FEE_RATE, 0.05, 0.95, 5, 295, 300)


def load():
    markets = []
    for path in sorted(CACHE.glob("*.json")):
        day = json.loads(path.read_text())
        spot = {int(t): p for t, p in day["spot"]}

        def price(t, spot=spot):
            for back in range(6):
                if t - back in spot:
                    return spot[t - back]
            return None

        for m in day["markets"]:
            prepared = prepare(m, price)
            if prepared:
                prepared["day"] = path.stem
                markets.append(prepared)
    return markets


def prepare(m, price):
    """Per-second fair probabilities and inferred asks for one market."""
    start = m["start"]
    before = [price(start - i) for i in range(AVERAGE)]
    path = [price(start + i) for i in range(-1, WINDOW + 1)]  # path[i + 1] = price at i
    if None in before or None in path:
        return None
    strike = sum(before) / AVERAGE
    history = {w: [price(start - w + i) for i in range(w)] for w in VOL_WINDOWS}
    if any(None in h for h in history.values()):
        return None
    probs = {w: [0.5] * WINDOW for w in VOL_WINDOWS}
    series = {w: list(history[w]) for w in VOL_WINDOWS}
    known_sum, known_count = 0.0, 0
    for t in range(WINDOW):
        seen = path[t]  # the last full second before t: no peeking into second t
        if t - 1 >= WINDOW - AVERAGE:
            known_sum += seen
            known_count += 1
        for w in VOL_WINDOWS:
            series[w].append(seen)
            sigma = volatility(series[w][-w:])
            probs[w][t] = fair_up_probability(
                strike, seen, sigma, t, WINDOW, AVERAGE, known_sum, known_count
            )
    asks = [[None, None] for _ in range(WINDOW + 12)]
    for t, index, side, p, _size in m["trades"]:
        if side == "SELL":  # a taker selling one side lifts the other side's offer
            index, p = 1 - index, 1 - p
        if 0 <= t < WINDOW + 12 and 0.01 <= p <= 0.99:
            slot = asks[t]
            slot[index] = p if slot[index] is None else max(slot[index], p)
    return {"start": start, "up_won": m["up_won"], "probs": probs, "asks": asks}


def simulate(markets, params: UpDownParams, latency: int, slip: float):
    pnl, staked, results = 0.0, 0.0, []
    signals = misses = 0
    for m in markets:
        probs, asks = m["probs"][params.vol_window_secs], m["asks"]
        for t in range(params.earliest_sec, min(params.latest_sec, WINDOW - 1) + 1):
            ask_up, ask_down = asks[t]
            pick = choose(probs[t], ask_up, ask_down, t, params)
            if pick is None:
                continue
            signals += 1
            index = 0 if pick.outcome is Outcome.UP else 1
            fill = asks[t + latency][index]
            if fill is None or fill > pick.price + slip:
                misses += 1
                continue
            shares = STAKE / fill
            profit = settle(pick.outcome, m["up_won"], shares, fill, params.fee_rate)
            pnl += profit
            staked += STAKE
            results.append(profit)
            break
    n = len(results)
    if n < 2:
        return {"trades": n, "roi%": 0.0, "t": 0.0, "pnl": 0.0, "win%": 0.0, "fill%": 0.0}
    mean = pnl / n
    sd = math.sqrt(sum((r - mean) ** 2 for r in results) / (n - 1))
    return {
        "trades": n,
        "roi%": round(100 * pnl / staked, 2),
        "t": round(mean / (sd / math.sqrt(n)), 2) if sd else 0.0,
        "pnl": round(pnl, 1),
        "win%": round(100 * sum(r > 0 for r in results) / n, 1),
        "fill%": round(100 * n / max(signals, 1), 1),
    }


def grid():
    for edge, (early, late), (lo, hi), vol in itertools.product(
        (0.03, 0.05, 0.08, 0.12, 0.18),
        ((5, 295), (5, 235), (60, 295), (180, 295), (240, 295), (240, 285)),
        ((0.05, 0.95), (0.15, 0.85), (0.05, 0.70), (0.30, 0.95)),
        VOL_WINDOWS,
    ):
        yield replace(
            BASE, min_edge=edge, earliest_sec=early, latest_sec=late,
            min_price=lo, max_price=hi, vol_window_secs=vol,
        )  # fmt: skip


def describe(p: UpDownParams) -> str:
    return (
        f"edge>={p.min_edge:.2f} secs {p.earliest_sec}-{p.latest_sec} "
        f"price {p.min_price:.2f}-{p.max_price:.2f} vol {p.vol_window_secs}s"
    )


def stats(results: list[float]) -> dict:
    n = len(results)
    if n < 2:
        return {"trades": n, "roi%": 0.0, "t": 0.0, "pnl": 0.0}
    mean = sum(results) / n
    sd = math.sqrt(sum((r - mean) ** 2 for r in results) / (n - 1))
    return {
        "trades": n,
        "roi%": round(100 * mean / STAKE, 2),
        "t": round(mean / (sd / math.sqrt(n)), 2) if sd else 0.0,
        "pnl": round(sum(results), 1),
    }


def profits(markets, params: UpDownParams, latency: int, slip: float) -> list[float]:
    """Per-trade profit, the same rule as `simulate` without the summary."""
    out = []
    for m in markets:
        probs, asks = m["probs"][params.vol_window_secs], m["asks"]
        for t in range(params.earliest_sec, min(params.latest_sec, WINDOW - 1) + 1):
            pick = choose(probs[t], asks[t][0], asks[t][1], t, params)
            if pick is None:
                continue
            index = 0 if pick.outcome is Outcome.UP else 1
            fill = asks[t + latency][index]
            if fill is None or fill > pick.price + slip:
                continue
            out.append(settle(pick.outcome, m["up_won"], STAKE / fill, fill, params.fee_rate))
            break
    return out


def leave_one_day_out(markets, latency: int, slip: float) -> None:
    """Tune on six days, trade the seventh with that choice, rotate through every day.

    Every traded day is one the chosen parameters never saw, so the pooled result is an
    honest estimate of what tuning buys, on seven times the data of a single split.
    """
    days = sorted({m["day"] for m in markets})
    by_day = {d: [m for m in markets if m["day"] == d] for d in days}
    table = {
        params: {d: profits(by_day[d], params, latency, slip) for d in days} for params in grid()
    }
    pooled: list[float] = []
    chosen = []
    for held in days:
        best, best_t = None, -9.0
        for params, per_day in table.items():
            rest = [x for d in days if d != held for x in per_day[d]]
            if len(rest) < max(100, len(markets) // 14):
                continue
            score = stats(rest)["t"]
            if score > best_t:
                best, best_t = params, score
        if best is None:
            continue
        pooled += table[best][held]
        chosen.append(f"{held}: {describe(best)} -> {stats(table[best][held])}")
    print(f"\n## Leave one day out, latency {latency}s, slip {slip:.2f}")
    for line in chosen:
        print("  ", line)
    print("   POOLED OUT-OF-SAMPLE:", stats(pooled))
    untuned = [x for d in days for x in profits(by_day[d], BASE, latency, slip)]
    print(
        "   untuned baseline, same days:",
        stats(untuned),
        "| by day roi%:",
        [stats(profits(by_day[d], BASE, latency, slip))["roi%"] for d in days],
    )


def main() -> None:
    markets = load()
    days = sorted({m["day"] for m in markets})
    if len(sys.argv) > 1 and sys.argv[1] == "lodo":
        for latency, slip in ((1, 0.02), (2, 0.02), (3, 0.02), (1, 0.0)):
            leave_one_day_out(markets, latency, slip)
        return
    holdout = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    train = [m for m in markets if m["day"] in days[:-holdout]]
    test = [m for m in markets if m["day"] in days[-holdout:]]
    print(
        f"days {days[0]}..{days[-1]}  markets {len(markets)}  "
        f"tune on {len(train)}  hold out {len(test)}"
    )

    print("\n## Untuned baseline, every day")
    for latency in (1, 2, 3):
        for slip in (0.0, 0.02):
            print(f"latency {latency}s slip {slip:.2f}", simulate(markets, BASE, latency, slip))

    for latency in (1, 2, 3):
        slip = 0.01
        scored = []
        for params in grid():
            r = simulate(train, params, latency, slip)
            if r["trades"] >= max(100, len(train) // 12):
                scored.append((r["t"], r, params))
        scored.sort(key=lambda x: -x[0])
        print(f"\n## Latency {latency}s, slip {slip}: best five on the tuning days, then held out")
        for _score, r, params in scored[:5]:
            out = simulate(test, params, latency, slip)
            print(f"{describe(params):52} tune {r} | held out {out}")
        positive = sum(1 for _s, r, _p in scored if r["roi%"] > 0)
        print(f"   {positive} of {len(scored)} parameter sets were profitable on the tuning days")


if __name__ == "__main__":
    main()
