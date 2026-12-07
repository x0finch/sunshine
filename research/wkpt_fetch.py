"""Cache what the weekend short put (WKPT) backtest needs, from each venue's public history.

Deribit: option trades from 16:00 to 20:00 UTC every Friday (each carries the mark price
and the index), the list of every instrument it ever listed, and its daily delivery
prices. Its trade history starts on 2024-11-22.

OKX: the full option order book at 18:00 UTC every Friday for puts expiring that Sunday,
rebuilt from the venue's daily L2 archive (one tar per day, one file per instrument),
plus the BTC-USD index around entry and around the Sunday 08:00 settlement. The archive
starts on 2023-01-01.

Usage: uv run python research/wkpt_fetch.py deribit|okx|index FIRST_FRIDAY LAST_FRIDAY
"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import re
import sys
import tarfile
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

CACHE = pathlib.Path(__file__).parent / ".cache" / "wkpt"
UA = {"User-Agent": "Mozilla/5.0"}
ENTRY_HOUR = 18
DERIBIT = "https://history.deribit.com/api/v2/public/"
OKX = "https://www.okx.com/api/v5/"
BOOK_LEVELS = 20


def get_json(url: str, timeout: float = 60) -> dict:
    for attempt in range(6):
        try:
            with urllib.request.urlopen(
                urllib.request.Request(url, headers=UA), timeout=timeout
            ) as r:
                return json.load(r)
        except OSError:
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"giving up on {url}")


def ms(t: dt.datetime) -> int:
    return int(t.timestamp() * 1000)


def fridays(first: dt.date, last: dt.date) -> list[dt.date]:
    return [first + dt.timedelta(days=7 * i) for i in range((last - first).days // 7 + 1)]


# ---------------------------------------------------------------- Deribit


def deribit_instruments() -> None:
    target = CACHE / "deribit_instruments.json"
    if target.exists():
        return
    rows = []
    for expired in ("true", "false"):
        q = urllib.parse.urlencode({"currency": "BTC", "kind": "option", "expired": expired})
        for i in get_json(DERIBIT + "get_instruments?" + q, timeout=180)["result"]:
            rows.append([i["instrument_name"], i["creation_timestamp"], i["expiration_timestamp"]])
    target.write_text(json.dumps(rows))


def deribit_delivery() -> None:
    target = CACHE / "deribit_delivery.json"
    out: dict[str, float] = {}
    offset = 0
    while True:
        q = urllib.parse.urlencode({"index_name": "btc_usd", "count": 1000, "offset": offset})
        page = get_json("https://www.deribit.com/api/v2/public/get_delivery_prices?" + q)["result"]
        out.update({r["date"]: r["delivery_price"] for r in page["data"]})
        offset += len(page["data"])
        if not page["data"] or offset >= page["records_total"]:
            break
    target.write_text(json.dumps(out))


def deribit_friday(friday: dt.date) -> None:
    target = CACHE / "deribit" / f"{friday}.json"
    if target.exists():
        return
    start = ms(dt.datetime.combine(friday, dt.time(ENTRY_HOUR - 2), dt.UTC))
    end = start + 4 * 3_600_000
    horizon = start + 5 * 86_400_000
    rows: list[list] = []
    for _ in range(200):
        q = urllib.parse.urlencode(
            {
                "currency": "BTC",
                "kind": "option",
                "start_timestamp": start,
                "end_timestamp": end,
                "count": 1000,
                "sorting": "asc",
            }
        )
        result = get_json(DERIBIT + "get_last_trades_by_currency_and_time?" + q)["result"]
        trades = result["trades"]
        for t in trades:
            _, expiry, _, _ = t["instrument_name"].split("-")
            when = dt.datetime.strptime(expiry, "%d%b%y").replace(tzinfo=dt.UTC)
            if ms(when) <= horizon:
                rows.append(
                    [
                        t["instrument_name"],
                        t["timestamp"],
                        t["price"],
                        t["mark_price"],
                        t["index_price"],
                        t.get("iv"),
                        t["direction"],
                        t["amount"],
                    ]
                )
        if not result.get("has_more") or not trades:
            break
        start = trades[-1]["timestamp"] + 1
    target.write_text(json.dumps(rows))


# ---------------------------------------------------------------- OKX


def okx_archive_url(day: dt.date) -> str | None:
    begin = ms(dt.datetime.combine(day, dt.time(), dt.UTC))
    q = urllib.parse.urlencode(
        {
            "module": 4,
            "instType": "OPTION",
            "instFamilyList": "BTC-USD",
            "dateAggrType": "daily",
            "begin": begin,
            "end": begin,
        }
    )
    data = get_json(OKX + "public/market-data-history?" + q)["data"]
    files = [g for d in data for de in d["details"] for g in de["groupDetails"]]
    # The L2 archive is cut on UTC days (checked: the first record of a day's file is at
    # 00:00 UTC), unlike the trade and candle archives, which are cut at 16:00 UTC.
    files = [f for f in files if f["filename"].endswith(f"{day}.tar.gz")]
    return files[0]["url"] if files else None


def apply(book: dict[str, float], levels: list[list[str]]) -> None:
    for price, size, *_ in levels:
        if float(size) == 0:
            book.pop(price, None)
        else:
            book[price] = float(size)


def okx_friday(friday: dt.date) -> None:
    target = CACHE / "okx" / f"{friday}.json"
    if target.exists():
        return
    url = okx_archive_url(friday)
    if url is None:
        target.write_text(json.dumps({"missing": True}))
        return
    sunday = friday + dt.timedelta(days=2)
    wanted = re.compile(rf"BTC-USD-{sunday:%y%m%d}-(\d+)-P-L2orderbook")
    cutoff = ms(dt.datetime.combine(friday, dt.time(ENTRY_HOUR), dt.UTC))
    books: dict[str, dict] = {}
    listed: list[str] = []
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers=UA)
            with (
                urllib.request.urlopen(request, timeout=600) as r,
                tarfile.open(fileobj=r, mode="r|gz") as archive,
            ):
                for member in archive:
                    name = member.name.rsplit("/", 1)[-1]
                    inst = name.split("-L2orderbook")[0]
                    if "-P-" in name or "-C-" in name:
                        listed.append(inst)
                    match = wanted.match(name)
                    if not match:
                        continue
                    handle = archive.extractfile(member)
                    if handle is None:
                        continue
                    bids: dict[str, float] = {}
                    asks: dict[str, float] = {}
                    last_ts, actions = None, set()
                    for line in handle:
                        at = line.index(b'"ts":"') + 6
                        ts = int(line[at : line.index(b'"', at)])
                        if ts > cutoff:
                            break
                        rec = json.loads(line)
                        actions.add(rec["action"])
                        if rec["action"] == "snapshot":
                            bids, asks = {}, {}
                        apply(bids, rec.get("bids", []))
                        apply(asks, rec.get("asks", []))
                        last_ts = ts
                    if last_ts is None:
                        continue
                    top_b = sorted(((float(p), s) for p, s in bids.items()), reverse=True)
                    top_a = sorted((float(p), s) for p, s in asks.items())
                    books[inst] = {
                        "ts": last_ts,
                        "bids": top_b[:BOOK_LEVELS],
                        "asks": top_a[:BOOK_LEVELS],
                        "actions": sorted(actions),
                    }
            break
        except (OSError, tarfile.TarError, EOFError):
            books, listed = {}, []
            time.sleep(10 * (attempt + 1))
    else:
        raise RuntimeError(f"giving up on {friday}")
    sunday_listed = sorted({i for i in listed if f"-{sunday:%y%m%d}-" in i})
    target.write_text(json.dumps({"books": books, "listed_sunday": sunday_listed}))
    print(friday, len(books), "books", flush=True)


def okx_index(friday: dt.date) -> None:
    """1-minute BTC-USD index: 17:30-18:30 Friday and 07:00-08:00 Sunday."""
    target = CACHE / "okx_index" / f"{friday}.json"
    if target.exists():
        return
    out: dict[str, float] = {}
    for anchor in (
        dt.datetime.combine(friday, dt.time(18, 30), dt.UTC),
        dt.datetime.combine(friday + dt.timedelta(days=2), dt.time(8), dt.UTC),
    ):
        q = urllib.parse.urlencode(
            {"instId": "BTC-USD", "bar": "1m", "after": ms(anchor) + 1, "limit": 100}
        )
        for row in get_json(OKX + "market/history-index-candles?" + q)["data"]:
            out[row[0]] = float(row[1])
        time.sleep(0.25)
    target.write_text(json.dumps(out))


def okx_settlements() -> None:
    """The venue's own settlement prices: only the last three months are published."""
    q = urllib.parse.urlencode({"instType": "OPTION", "instFamily": "BTC-USD", "limit": 100})
    rows = get_json(OKX + "public/delivery-exercise-history?" + q)["data"]
    (CACHE / "okx_settlements.json").write_text(
        json.dumps({r["ts"]: float(r["details"][0]["px"]) for r in rows})
    )


if __name__ == "__main__":
    venue = sys.argv[1]
    days = fridays(dt.date.fromisoformat(sys.argv[2]), dt.date.fromisoformat(sys.argv[3]))
    assert all(d.weekday() == 4 for d in days), "dates must be Fridays"
    for sub in ("deribit", "okx", "okx_index"):
        (CACHE / sub).mkdir(parents=True, exist_ok=True)
    if venue == "deribit":
        deribit_instruments()
        deribit_delivery()
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(deribit_friday, days))
    elif venue == "okx":
        with ThreadPoolExecutor(3) as pool:
            list(pool.map(okx_friday, days))
    elif venue == "index":
        okx_settlements()
        for d in days:
            okx_index(d)
    print("done", venue, len(days))
