"""Polymarket vs Kalshi on the same game: does buying both sides cost less than 1?

    uv run python research/pm_profit_mechanical_crossvenue.py MINUTES [EVERY_SECONDS]

Pairs NBA, NHL and NFL moneyline markets (Polymarket `sportsMarketType == moneyline`,
Kalshi KXNBAGAME / KXNHLGAME / KXNFLGAME) by date and team code, then repeatedly prices
"team A on one venue + team B on the other" from executable asks and their sizes.
Polymarket taker fee from the market's own schedule; Kalshi taker fee
0.07 * P * (1 - P) per contract times the series fee multiplier (general fee table).
"""

from __future__ import annotations

import datetime as dt
import json
import sys
import time

import httpx
import pm_profit_mechanical_common as c

KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
SERIES = {"nba-": "KXNBAGAME", "nhl-": "KXNHLGAME", "nfl-": "KXNFLGAME"}
KALSHI_RATE = 0.07
KX = httpx.Client(headers={"User-Agent": "research-client/1.0"}, timeout=30)
MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]


def kget(path: str, params: dict | None = None) -> dict | None:
    for attempt in range(5):
        time.sleep(0.25)
        try:
            r = KX.get(KALSHI + path, params=params)
            if r.status_code == 200:
                return r.json()
            if r.status_code == 429 or r.status_code >= 500:
                time.sleep(2**attempt)
                continue
            return None
        except httpx.HTTPError:
            time.sleep(2**attempt)
    return None


def kalshi_events() -> list[dict]:
    out = []
    for series in SERIES.values():
        mult = float((kget(f"/series/{series}") or {}).get("series", {}).get("fee_multiplier") or 1)
        r = kget(
            "/events",
            {
                "series_ticker": series,
                "status": "open",
                "limit": 200,
                "with_nested_markets": "true",
            },
        )
        for ev in (r or {}).get("events", []):
            parts = ev["event_ticker"].split("-")[1]  # e.g. 26DEC02BKNOKC
            try:
                day = dt.date(2000 + int(parts[:2]), MONTHS.index(parts[2:5]) + 1, int(parts[5:7]))
            except ValueError:
                continue
            codes = {m["ticker"].split("-")[-1]: m for m in ev.get("markets", [])}
            out.append(
                {
                    "series": series,
                    "ticker": ev["event_ticker"],
                    "day": day,
                    "codes": codes,
                    "mult": mult,
                    "title": ev.get("title"),
                }
            )
    return out


def pair(pm_events: list[dict], kev: list[dict]) -> list[dict]:
    pairs = []
    for e in pm_events:
        slug = e.get("slug") or ""
        prefix = next((p for p in SERIES if slug.startswith(p)), None)
        if not prefix:
            continue
        bits = slug.split("-")
        if len(bits) < 6:
            continue
        p1, p2 = bits[1].upper(), bits[2].upper()
        try:
            day = dt.date(int(bits[3]), int(bits[4]), int(bits[5]))
        except ValueError:
            continue
        ml = [
            m
            for m in e["markets"]
            if m.get("sportsMarketType") == "moneyline"
            and not m.get("closed")
            and m.get("acceptingOrders")
        ]
        if len(ml) != 1:
            continue
        m = ml[0]
        for k in kev:
            if (
                k["series"] != SERIES[prefix]
                or abs((k["day"] - day).days) > 1
                or len(k["codes"]) != 2
            ):
                continue
            c1 = next((code for code in k["codes"] if code.startswith(p1)), None)
            c2 = next((code for code in k["codes"] if code.startswith(p2) and code != c1), None)
            if c1 and c2:
                toks = c.tokens(m)
                pairs.append(
                    {
                        "pm_slug": slug,
                        "pm_market": m,
                        "pm_tokens": {c1: toks[0], c2: toks[1]},
                        "k": k,
                        "codes": (c1, c2),
                    }
                )
                break
    return pairs


def kalshi_yes_asks(ticker: str) -> list[tuple[float, float]]:
    ob = (kget(f"/markets/{ticker}/orderbook") or {}).get("orderbook_fp") or {}
    no_bids = [(float(p), float(s)) for p, s in ob.get("no_dollars") or []]
    return sorted((round(1 - p, 4), s) for p, s in no_bids)


def walk(a_levels, a_fee, b_levels, b_fee) -> dict:
    i = j = 0
    ua = ub = 0.0
    shares = cost = 0.0
    first = None
    while i < len(a_levels) and j < len(b_levels):
        pa, sa = a_levels[i]
        pb, sb = b_levels[j]
        unit = pa + a_fee(pa) + pb + b_fee(pb)
        if first is None:
            first = unit
        if unit >= 1:
            break
        q = min(sa - ua, sb - ub)
        shares += q
        cost += q * unit
        ua += q
        ub += q
        if ua >= sa - 1e-9:
            i, ua = i + 1, 0.0
        if ub >= sb - 1e-9:
            j, ub = j + 1, 0.0
    return {"first_unit": first, "shares": shares, "profit": shares - cost}


def sample(pairs: list[dict]) -> list[dict]:
    toks = [t for p in pairs for t in p["pm_tokens"].values()]
    bk = c.books(toks)
    rows = []
    for p in pairs:
        m, k = p["pm_market"], p["k"]
        kfee = lambda x, mult=k["mult"]: KALSHI_RATE * mult * x * (1 - x)  # noqa: E731
        pfee = lambda x, mk=m: c.fee_per_share(mk, x)  # noqa: E731
        c1, c2 = p["codes"]
        k_asks = {code: kalshi_yes_asks(k["codes"][code]["ticker"]) for code in (c1, c2)}
        for pm_team, k_team in ((c1, c2), (c2, c1)):
            pm_asks = (bk.get(p["pm_tokens"][pm_team]) or {}).get("asks") or []
            res = walk(pm_asks, pfee, k_asks[k_team], kfee)
            rows.append(
                {
                    "ts": time.time(),
                    "pm": p["pm_slug"],
                    "k": k["ticker"],
                    "pm_team": pm_team,
                    "k_team": k_team,
                    "pm_ask": pm_asks[0] if pm_asks else None,
                    "k_ask": k_asks[k_team][0] if k_asks[k_team] else None,
                    **res,
                }
            )
    return rows


if __name__ == "__main__":
    minutes = float(sys.argv[1])
    every = float(sys.argv[2]) if len(sys.argv) > 2 else 120
    events = json.loads((c.CACHE / "events_latest.json").read_text())
    kev = kalshi_events()
    pairs = pair(events, kev)
    print("kalshi events", len(kev), "pairs", len(pairs), flush=True)
    rules = [
        {
            "pm": p["pm_slug"],
            "pm_rules": p["pm_market"]["description"],
            "k": p["k"]["ticker"],
            "k_rules": [p["k"]["codes"][x].get("rules_primary") for x in p["codes"]]
            + [p["k"]["codes"][p["codes"][0]].get("rules_secondary")],
        }
        for p in pairs
    ]
    c.save("crossvenue_rules.json", rules)
    out = c.CACHE / f"crossvenue_{int(time.time())}.jsonl"
    stop = time.time() + minutes * 60
    while time.time() < stop:
        t0 = time.time()
        rows = sample(pairs)
        with out.open("a") as fh:
            for r in rows:
                fh.write(json.dumps(r) + "\n")
        best = min((r["first_unit"] for r in rows if r["first_unit"]), default=None)
        print(
            dt.datetime.now(dt.UTC).isoformat(),
            "rows",
            len(rows),
            "best unit",
            best,
            "profitable",
            sum(r["profit"] > 0 for r in rows),
            flush=True,
        )
        time.sleep(max(0, every - (time.time() - t0)))
