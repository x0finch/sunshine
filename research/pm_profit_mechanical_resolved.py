"""How often does a side priced 0.95+ before resolution actually lose?

    uv run python research/pm_profit_mechanical_resolved.py fetch [DAYS] [PER_DAY] [nonsports]
    uv run python research/pm_profit_mechanical_resolved.py report

`fetch` lists resolved markets (end date in each of the last DAYS UTC days, volume at
least MIN_VOLUME, short crypto Up/Down series excluded), samples up to PER_DAY per day,
and caches the hourly price history of each market's first outcome token up to its
close. `report` reads, at several horizons before the close, which side was priced
0.95 or more and whether it won. The history price is Polymarket's own series (not an
executable ask), so the yield side of this is optimistic by about half a spread.
"""

from __future__ import annotations

import datetime as dt
import json
import random
import sys
from collections import defaultdict

import pm_profit_mechanical_common as c

DIR = c.CACHE / "resolved"
DIR.mkdir(exist_ok=True)
MIN_VOLUME = 10_000
HORIZONS_H = (1, 6, 24, 72, 168)
STALE_H = 3
BANDS = ((0.95, 0.97), (0.97, 0.99), (0.99, 0.995), (0.995, 1.0001))
SEED = 7


def is_short_crypto(m: dict) -> bool:
    s = m.get("slug") or ""
    return "updown" in s or "up-or-down" in s


def closed_ts(m: dict) -> float | None:
    s = m.get("closedTime")
    if not s:
        return None
    s = s.replace(" ", "T")
    if s.endswith("+00"):
        s += ":00"
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def list_day(day: dt.date) -> list[dict]:
    out, cur = [], None
    while True:
        p = {
            "closed": "true",
            "limit": 100,
            "end_date_min": f"{day.isoformat()}T00:00:00Z",
            "end_date_max": f"{(day + dt.timedelta(days=1)).isoformat()}T00:00:00Z",
            "volume_num_min": MIN_VOLUME,
        }
        if cur:
            p["after_cursor"] = cur
        r = c.get(f"{c.GAMMA}/markets/keyset", p)
        if not r or not r.get("markets"):
            break
        for m in r["markets"]:
            if is_short_crypto(m):
                continue
            ev = (m.get("events") or [{}])[0]
            out.append(
                {
                    "id": m["id"],
                    "slug": m.get("slug"),
                    "question": m.get("question"),
                    "event_slug": ev.get("slug"),
                    "outcomes": m.get("outcomes"),
                    "outcomePrices": m.get("outcomePrices"),
                    "tokens": c.tokens(m),
                    "endDate": m.get("endDate"),
                    "closedTime": m.get("closedTime"),
                    "volume": m.get("volumeNum"),
                    "fee_rate": (m.get("feeSchedule") or {}).get("rate", 0)
                    if m.get("feesEnabled")
                    else 0,
                    "negRisk": m.get("negRisk"),
                }
            )
        cur = r.get("next_cursor")
        if not cur:
            break
    return out


def fetch(days: int, per_day: int, non_sports_only: bool = False) -> None:
    rng = random.Random(SEED)
    today = dt.datetime.now(dt.UTC).date()
    for k in range(1, days + 1):
        day = today - dt.timedelta(days=k)
        f = DIR / f"markets_{day.isoformat()}.json"
        if f.exists():
            ms = json.loads(f.read_text())
        else:
            ms = list_day(day)
            f.write_text(json.dumps(ms))
        pool = [m for m in ms if category(m) != "sports"] if non_sports_only else ms
        sample = pool if len(pool) <= per_day else rng.sample(pool, per_day)
        hf = DIR / f"hist_{day.isoformat()}.jsonl"
        done = set()
        if hf.exists():
            done = {json.loads(line)["id"] for line in hf.read_text().splitlines() if line}
        with hf.open("a") as fh:
            for m in sample:
                if m["id"] in done or not m["tokens"]:
                    continue
                ct = closed_ts(m)
                if not ct:
                    continue
                h = c.get(
                    f"{c.CLOB}/prices-history",
                    {
                        "market": m["tokens"][0],
                        "startTs": int(ct) - 8 * 86400,
                        "endTs": int(ct),
                        "fidelity": 60,
                    },
                )
                fh.write(
                    json.dumps({"id": m["id"], "history": (h or {}).get("history", [])}) + "\n"
                )
        print(day, "markets", len(ms), "sampled", len(sample), flush=True)


def category(m: dict) -> str:
    s = (m.get("event_slug") or m.get("slug") or "").lower()
    q = (m.get("question") or "").lower()
    sports_prefix = (
        "nba-",
        "nfl-",
        "nhl-",
        "mlb-",
        "cbb-",
        "cfb-",
        "epl-",
        "ucl-",
        "lal-",
        "sea-",
        "bun-",
        "fl1-",
        "uel-",
        "mls-",
        "atp-",
        "wta-",
        "ufc-",
        "cs2-",
        "lol-",
        "dota2-",
        "val-",
        "ncaab-",
        "wnba-",
        "mex-",
        "bra-",
        "arg-",
        "tur-",
        "ere-",
        "por-",
        "elc-",
        "spl-",
        "jpn-",
        "kor-",
        "aus-",
        "chn-",
    )
    if s.startswith(sports_prefix) or " vs. " in q or " vs " in q or "o/u" in q or "spread" in q:
        return "sports"
    if any(w in s for w in ("bitcoin", "ethereum", "solana", "xrp", "btc", "eth-", "crypto")):
        return "crypto"
    if any(w in s for w in ("temperature", "weather", "rain", "snow")):
        return "weather"
    if any(w in s for w in ("tweet", "mention", "say", "post")):
        return "mentions"
    return "other"


def wilson_upper(k: int, n: int, z: float = 1.96) -> float | None:
    if not n:
        return None
    p = k / n
    d = 1 + z * z / n
    return (p + z * z / (2 * n) + z * ((p * (1 - p) + z * z / (4 * n)) / n) ** 0.5) / d


def report() -> dict:
    markets = {}
    for f in sorted(DIR.glob("markets_*.json")):
        for m in json.loads(f.read_text()):
            markets[m["id"]] = m
    hist = {}
    for f in sorted(DIR.glob("hist_*.jsonl")):
        for line in f.read_text().splitlines():
            if line:
                r = json.loads(line)
                hist[r["id"]] = r["history"]
    n_markets = n_clean = 0
    stats: dict = defaultdict(lambda: [0, 0, 0.0])  # (horizon, band, cat) -> [n, lost, sum price]
    losers: list = []
    for mid, h in hist.items():
        m = markets.get(mid)
        if not m or not h:
            continue
        n_markets += 1
        try:
            final = [float(x) for x in json.loads(m["outcomePrices"])]
        except (TypeError, ValueError):
            continue
        if sorted(final) != [0.0, 1.0]:
            continue
        n_clean += 1
        yes_won = final[0] == 1.0
        ct = closed_ts(m)
        cat = category(m)
        for hz in HORIZONS_H:
            t = ct - hz * 3600
            pts = [x for x in h if x["t"] <= t]
            if not pts or t - pts[-1]["t"] > STALE_H * 3600:
                continue
            p = float(pts[-1]["p"])
            fav_p, fav_won = (p, yes_won) if p >= 0.5 else (1 - p, not yes_won)
            for lo, hi in BANDS:
                if lo <= fav_p < hi:
                    for key in ((hz, lo, cat), (hz, lo, "all")):
                        stats[key][0] += 1
                        stats[key][1] += 0 if fav_won else 1
                        stats[key][2] += fav_p
                    if not fav_won:
                        losers.append((hz, round(fav_p, 4), cat, m["question"], m["closedTime"]))
    rows = []
    for (hz, lo, cat), (n, lost, psum) in sorted(stats.items()):
        rows.append(
            {
                "horizon_h": hz,
                "band_lo": lo,
                "cat": cat,
                "n": n,
                "lost": lost,
                "loss_rate": lost / n if n else None,
                "avg_price": psum / n if n else None,
                "edge_per_share": (1 - lost / n) - psum / n if n else None,
                "loss_rate_95_upper": wilson_upper(lost, n),
            }
        )
    out = {
        "n_markets_with_history": n_markets,
        "n_clean_binary": n_clean,
        "rows": rows,
        "losers": losers,
    }
    c.save("resolved_report.json", out)
    return out


if __name__ == "__main__":
    if sys.argv[1] == "fetch":
        fetch(
            int(sys.argv[2]) if len(sys.argv) > 2 else 30,
            int(sys.argv[3]) if len(sys.argv) > 3 else 300,
            "nonsports" in sys.argv,
        )
    else:
        r = report()
        print(
            "markets with history", r["n_markets_with_history"], "clean binary", r["n_clean_binary"]
        )
        for row in r["rows"]:
            if row["cat"] == "all" or row["n"] >= 30:
                print(row)
        print("losers", len(r["losers"]))
        for x in r["losers"][:60]:
            print(x)
