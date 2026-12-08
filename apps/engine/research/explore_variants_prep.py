"""Load the cached Deribit days once and save a compact pickle for the variant search.

Same inputs as `long_history_backtest.py` (real listing, each listed contract priced at
the volatility of the nearest traded strike), but listed out to 50 days instead of 28 so
longer tenors can be tested. Also fetches BTC-PERPETUAL daily closes from 2019-02 so
averages of up to 90 days exist from 2019-07-01. Missing days reuse the previous day's
market, exactly as the existing scripts do.

    uv run python research/explore_variants_prep.py
"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import pickle
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import call
from ma_strike_real_iv import implied_vol
from service_rule_backtest import CACHE, crossing_costs, load_day

OUT = CACHE / "explore_variants"
FIRST, END = dt.date(2019, 5, 20), dt.date(2026, 11, 28)
GRID_DAYS = 50
GRID_WIDTH = 0.35


def pre_history() -> dict[dt.date, float]:
    """BTC-PERPETUAL price at 09:00 UTC per day, 2019-02-01 to FIRST."""
    path = OUT / "perp_0900_2019.json"
    if not path.exists():
        start = dt.datetime(2019, 2, 1, tzinfo=dt.UTC)
        stop = dt.datetime.combine(FIRST + dt.timedelta(days=1), dt.time(), dt.UTC)
        bars = call(
            "get_tradingview_chart_data",
            instrument_name="BTC-PERPETUAL",
            start_timestamp=int(start.timestamp() * 1000),
            end_timestamp=int(stop.timestamp() * 1000),
            resolution=60,
        )
        rows = list(zip(bars["ticks"], bars["open"], strict=True))
        path.write_text(json.dumps(rows))
    out = {}
    for ts, opened in json.loads(path.read_text()):
        when = dt.datetime.fromtimestamp(ts / 1000, dt.UTC)
        if when.hour == 9:
            out[when.date()] = opened
    return out


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    by_expiry: dict[dt.date, list[tuple[float, bool, int]]] = {}
    for name, created, _expires in json.loads((CACHE / "instruments.json").read_text()):
        _, code, strike, kind = name.split("-")
        expiry = dt.datetime.strptime(code, "%d%b%y").date()
        by_expiry.setdefault(expiry, []).append((float(strike), kind == "P", created))

    days = {}
    prev = None
    for i in range((END - FIRST).days + 1):
        day = FIRST + dt.timedelta(days=i)
        loaded = load_day(day)
        if loaded is None:
            if prev is None:
                continue
            days[day] = prev
            continue
        spot, surface, _q, _t = loaded
        check = dt.datetime.combine(day, dt.time(9), dt.UTC).timestamp() * 1000
        listed: dict[dt.date, list[tuple[float, bool, float]]] = {}
        for ahead in range(1, GRID_DAYS + 1):
            expiry = day + dt.timedelta(days=ahead)
            for strike, put, created in by_expiry.get(expiry, []):
                if created > check or abs(strike / spot - 1) > GRID_WIDTH:
                    continue
                iv = implied_vol(surface, ahead, strike, put)
                if iv:
                    listed.setdefault(expiry, []).append((strike, put, iv))
        prev = (spot, surface, listed)
        days[day] = prev
        if day.day == 1:
            print(day, flush=True)

    costs = crossing_costs(FIRST, END)
    with (OUT / "days.pkl").open("wb") as fh:
        pickle.dump({"days": days, "costs": costs, "pre": pre_history()}, fh)


if __name__ == "__main__":
    main()
