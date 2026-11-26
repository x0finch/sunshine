"""Independent re-computation of the daily decision.

Deliberately shares no code with `arb`: it re-implements the rule from the written
specification on raw OKX public data, so agreement with the service is evidence and
not a tautology. Standard library only.

    python scripts/shadow.py                 # print today's expected decision
    python scripts/shadow.py --demo          # use the demo environment's option book
    python scripts/shadow.py --compare       # also diff against DATABASE_URL decisions

It models a flat account. On days the service holds a position, compare the signal
side and treat the contract choice as "what would be opened if flat".
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import urllib.parse
import urllib.request

HOST = "https://www.okx.com"
FAMILY = "BTC-USD"
MA_DAYS = 30
TARGET_DELTA = 0.25
BAND = (0.18, 0.32)
WIDE_BAND = (0.10, 0.42)
DAYS_MIN, DAYS_MAX, DAYS_TARGET = 3, 14, 7
MAX_SPREAD = 0.25
HOUR_MS = 3_600_000


def get(path: str, demo: bool, **params: str) -> list:
    url = f"{HOST}{path}?{urllib.parse.urlencode(params)}"
    headers = {"User-Agent": "Mozilla/5.0 (compatible; arb-shadow)"}
    if demo:
        headers["x-simulated-trading"] = "1"
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=15) as r:
        body = json.load(r)
    if body["code"] != "0":
        raise RuntimeError(f"{path}: {body['code']} {body['msg']}")
    return body["data"]


def index_at_0800(day_count: int, demo: bool) -> dict[dt.date, float]:
    """Open of the hourly candle that starts at 08:00 UTC."""
    out: dict[dt.date, float] = {}
    after = ""
    while len(out) < day_count:
        params = {"instId": FAMILY, "bar": "1H", "limit": "100"}
        if after:
            params["after"] = after
        # Demo publishes its own index series, a few dollars off the live one.
        rows = get("/api/v5/market/history-index-candles", demo, **params)
        if not rows:
            break
        for ts, opened, *_ in rows:
            when = dt.datetime.fromtimestamp(int(ts) / 1000, dt.UTC)
            if when.hour == 8:
                out[when.date()] = float(opened)
        after = rows[-1][0]
    return out


def expected(today: dt.date, demo: bool) -> dict:
    prices = index_at_0800(MA_DAYS + 2, demo)
    window = [today - dt.timedelta(days=i) for i in range(MA_DAYS)]
    missing = [d.isoformat() for d in window if d not in prices]
    if missing:
        return {"day": today.isoformat(), "action": "SKIP", "reason": f"missing {missing[:3]}"}
    spot = prices[today]
    average = sum(prices[d] for d in window) / MA_DAYS
    kind = "P" if spot > average else "C"
    result = {
        "day": today.isoformat(),
        "index": spot,
        "ma": round(average, 2),
        "target": "PUT" if kind == "P" else "CALL",
    }

    fridays = []
    for offset in range(DAYS_MIN, DAYS_MAX + 1):
        candidate = today + dt.timedelta(days=offset)
        if candidate.weekday() == 4:
            fridays.append((abs(offset - DAYS_TARGET), candidate))
    tickers = {
        t["instId"]: t
        for t in get("/api/v5/market/tickers", demo, instType="OPTION", instFamily=FAMILY)
    }
    deltas = {
        s["instId"]: s["deltaBS"]
        for s in get("/api/v5/public/opt-summary", demo, instFamily=FAMILY)
    }
    listed = {inst_id.split("-")[2] for inst_id in tickers}
    fridays = [f for f in sorted(fridays) if f[1].strftime("%y%m%d") in listed]
    if not fridays:
        return result | {"action": "SKIP", "reason": "no weekly expiry in range"}
    expiry = fridays[0][1]
    code = expiry.strftime("%y%m%d")

    candidates = []
    for inst_id, ticker in tickers.items():
        _, _, exp, strike, side = inst_id.split("-")
        if exp != code or side != kind or not deltas.get(inst_id):
            continue
        if not ticker["bidPx"] or not ticker["askPx"]:
            continue
        bid, ask = float(ticker["bidPx"]), float(ticker["askPx"])
        if bid <= 0 or ask < bid or (ask - bid) / ((ask + bid) / 2) > MAX_SPREAD:
            continue
        candidates.append((abs(float(deltas[inst_id])), float(strike), inst_id))

    for low, high in (BAND, WIDE_BAND):
        inside = [c for c in candidates if low <= c[0] <= high]
        if inside:
            delta, _, inst_id = min(inside, key=lambda c: (abs(c[0] - TARGET_DELTA), c[1]))
            return result | {
                "action": "OPEN",
                "expiry": expiry.isoformat(),
                "contract": f"{inst_id}.OKX",
                "abs_delta": round(delta, 4),
                "widened": (low, high) != BAND,
            }
    return result | {"action": "SKIP", "reason": "no contract inside delta bands"}


def compare(shadow: dict) -> int:
    import psycopg  # only needed for --compare

    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        row = conn.execute(
            "SELECT action, target, instrument_id, index_price, moving_average "
            "FROM decisions WHERE day = %s",
            (shadow["day"],),
        ).fetchone()
    if row is None:
        print("service: no decision recorded for this day")
        return 1
    action, target, instrument_id, index_price, average = row
    print(f"service: {action} target={target} contract={instrument_id} index={index_price}")
    problems = []
    if target != shadow.get("target"):
        problems.append("target side differs")
    if index_price is not None and abs(float(index_price) - shadow["index"]) > 1e-6:
        problems.append("index price differs")
    if average is not None and abs(float(average) - shadow["ma"]) > 0.01:
        problems.append("moving average differs")
    if action == "OPEN" and instrument_id != shadow.get("contract"):
        problems.append("contract differs (expected if quotes moved since 08:00)")
    print("MATCH" if not problems else "MISMATCH: " + "; ".join(problems))
    return 1 if problems else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--demo", action="store_true")
    parser.add_argument("--compare", action="store_true")
    args = parser.parse_args()
    shadow = expected(dt.datetime.now(dt.UTC).date(), args.demo)
    print("shadow: ", json.dumps(shadow))
    return compare(shadow) if args.compare else 0


if __name__ == "__main__":
    sys.exit(main())
