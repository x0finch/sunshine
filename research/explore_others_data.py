"""Prepared market data for the `explore_others_*` seller-strategy research.

Loads the cached Deribit trades once, takes the venue's real listing each day (via
`service_rule_backtest.with_real_listing`), and stores a compact pickle under
`research/.cache/explore_others/` so later runs start in seconds.

Also measures the cost of crossing the spread by option price bucket (cheap far
out-of-the-money options cost a larger share of their premium to cross than the
near-the-money options `crossing_costs` measures) and fetches Deribit's public funding
rate history for the perpetual.

    uv run python research/explore_others_data.py
"""

from __future__ import annotations

import bisect
import datetime as dt
import json
import pathlib
import pickle
import statistics
import sys
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import service_rule_backtest
from service_rule_backtest import crossing_costs, hourly_spot, load_day, with_real_listing

HERE = pathlib.Path(__file__).parent
CACHE = HERE / ".cache"
OUT = CACHE / "explore_others"
FIRST, END = dt.date(2019, 5, 20), dt.date(2026, 11, 28)
# Option price (BTC per coin) bucket edges for the crossing-cost measure.
PRICE_EDGES = (0.002, 0.005, 0.01, 0.02, 0.04)
BUCKET_TENOR = (1, 30)
BUCKET_WINDOW = 30
# Listed expiries up to this many days out (the shared helper defaults to 28).
LISTING_DAYS = 60
FUNDING_URL = "https://www.deribit.com/api/v2/public/get_funding_rate_history"


def price_bucket(price: float) -> int:
    return bisect.bisect_right(PRICE_EDGES, price)


def bucket_crossing(first: dt.date, last: dt.date) -> dict[dt.date, dict[int, tuple[float, float]]]:
    """Per day and price bucket: median taker sell and buy price relative to mark, last 30 days."""
    daily: dict[dt.date, dict[int, tuple[list, list]]] = {}
    day = first
    while day <= last:
        path = CACHE / f"{day}.json"
        buckets: dict[int, tuple[list, list]] = {}
        for name, price, _iv, _index, _ts, side, mark, _amount in (
            json.loads(path.read_text()) if path.exists() else []
        ):
            code = name.split("-")[1]
            ahead = (dt.datetime.strptime(code, "%d%b%y").date() - day).days
            if not mark or not BUCKET_TENOR[0] <= ahead <= BUCKET_TENOR[1]:
                continue
            sells, buys = buckets.setdefault(price_bucket(mark), ([], []))
            (sells if side == "sell" else buys).append(price / mark - 1)
        daily[day] = buckets
        day += dt.timedelta(days=1)
    out: dict[dt.date, dict[int, tuple[float, float]]] = {}
    for day in daily:
        row = {}
        for b in range(len(PRICE_EDGES) + 1):
            sells, buys = [], []
            for i in range(BUCKET_WINDOW):
                s, bu = daily.get(day - dt.timedelta(days=i), {}).get(b, ([], []))
                sells += s
                buys += bu
            if len(sells) >= 5 and len(buys) >= 5:
                row[b] = (statistics.median(sells), statistics.median(buys))
        out[day] = row
    return out


def funding_history(first: dt.date, last: dt.date) -> dict[int, float]:
    """Hourly funding of BTC-PERPETUAL: timestamp ms -> interest paid by longs over that hour."""
    path = OUT / "funding.json"
    if path.exists():
        return {int(k): v for k, v in json.loads(path.read_text()).items()}
    out: dict[int, float] = {}
    cursor = dt.datetime.combine(first, dt.time(), dt.UTC)
    stop = dt.datetime.combine(last + dt.timedelta(days=2), dt.time(), dt.UTC)
    while cursor < stop:
        nxt = min(cursor + dt.timedelta(days=30), stop)
        query = urllib.parse.urlencode(
            dict(
                instrument_name="BTC-PERPETUAL",
                start_timestamp=int(cursor.timestamp() * 1000),
                end_timestamp=int(nxt.timestamp() * 1000),
            )
        )
        request = urllib.request.Request(
            f"{FUNDING_URL}?{query}", headers={"User-Agent": "research"}
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            for row in json.load(response)["result"]:
                out[int(row["timestamp"])] = float(row["interest_1h"])
        cursor = nxt
    path.write_text(json.dumps(out))
    return out


def prepare() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    traded = {}
    for i in range((END - FIRST).days + 1):
        day = FIRST + dt.timedelta(days=i)
        loaded = load_day(day) or traded.get(day - dt.timedelta(days=1))
        if loaded:
            traded[day] = loaded
    service_rule_backtest.GRID_DAYS = LISTING_DAYS
    listed = with_real_listing(traded)
    days = {}
    for day, (spot, surface, _quotes, contracts) in listed.items():
        days[day] = (spot, surface, {k: v[0] for k, v in contracts.items()})
    hourly = hourly_spot(FIRST, END)
    costs = crossing_costs(FIRST, END)
    buckets = bucket_crossing(FIRST, END)
    try:
        funding = funding_history(FIRST, END)
    except OSError as exc:
        print("funding history unavailable:", type(exc).__name__)
        funding = {}
    with (OUT / "market.pkl").open("wb") as f:
        pickle.dump(
            dict(days=days, hourly=hourly, costs=costs, buckets=buckets, funding=funding), f
        )
    print("days", len(days), "funding hours", len(funding))


def load() -> dict:
    path = OUT / "market.pkl"
    if not path.exists():
        prepare()
    with path.open("rb") as f:
        return pickle.load(f)


if __name__ == "__main__":
    prepare()
