"""Does buying the heavy favourite shortly before resolution pay? ("bond" buying)

Sample: Gamma binary markets closed 2026-08-01..2026-11-30 with volume >= 20k,
short crypto Up/Down markets excluded. For each, the CLOB hourly price history
over the 8 days before closedTime; at horizons of 1, 3 and 7 days before close
the favourite (price >= 0.90) is recorded with whether it won.

Caveats measured elsewhere: the history price is not the ask, and closedTime is
only known in hindsight (scheduled events make it roughly predictable).
"""

from __future__ import annotations

import datetime as dt
import json
import random
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pandas as pd
from pm_profit_wallets_http import GAMMA, get

CLOB = "https://clob.polymarket.com"
ROOT = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets"
HORIZONS_D = [1, 3, 7]
BANDS = [0.90, 0.95, 0.98, 0.99, 1.0001]
N_MARKETS = 1500


def ts(s: str) -> int:
    s = s.replace(" ", "T").split(".")[0].replace("+00", "").rstrip("Z")
    return int(dt.datetime.fromisoformat(s).replace(tzinfo=dt.UTC).timestamp())


def markets() -> list[dict]:
    out, offset = [], 0
    while True:
        try:
            page = get(
                GAMMA,
                "/markets",
                {
                    "closed": "true",
                    "limit": 500,
                    "offset": offset,
                    "volume_num_min": 20000,
                    "end_date_min": "2026-08-01",
                    "end_date_max": "2026-12-01",
                    "order": "id",
                    "ascending": "true",
                },
            )
        except urllib.error.HTTPError:
            return out  # Gamma answers 500 past some offset; keep what was listed
        if not isinstance(page, list) or not page:
            return out
        out.extend(page)
        offset += 500
        if offset > 60000:
            return out


def category(slug: str) -> str:
    from pm_profit_wallets_features import category as cat

    return cat(slug, "")


def one(m: dict) -> list[dict]:
    try:
        prices = [float(x) for x in json.loads(m["outcomePrices"])]
        tokens = json.loads(m["clobTokenIds"])
    except (KeyError, TypeError, ValueError):
        return []
    if len(tokens) != 2 or sorted(prices) != [0.0, 1.0] or not m.get("closedTime"):
        return []
    close = ts(m["closedTime"])
    hist = get(
        CLOB,
        "/prices-history",
        {"market": tokens[0], "startTs": close - 8 * 86400, "endTs": close, "fidelity": 60},
    )
    pts = hist.get("history", []) if isinstance(hist, dict) else []
    rows = []
    for h in HORIZONS_D:
        at = close - h * 86400
        before = [p for p in pts if p["t"] <= at]
        if not before or at - before[-1]["t"] > 6 * 3600:
            continue
        p_yes = before[-1]["p"]
        fav = 0 if p_yes >= 0.5 else 1
        p_fav = p_yes if fav == 0 else 1 - p_yes
        rows.append(
            {
                "slug": m.get("slug", ""),
                "event": (m.get("events") or [{}])[0].get("slug", ""),
                "h_days": h,
                "p_fav": p_fav,
                "won": prices[fav] == 1.0,
                "fees": bool(m.get("feesEnabled")) and m.get("feeType") not in (None, "zero_fees"),
                "neg_risk": bool(m.get("negRisk")),
            }
        )
    return rows


def main() -> None:
    ms = [
        m
        for m in markets()
        if "updown" not in (m.get("slug") or "") and "up-or-down" not in (m.get("slug") or "")
    ]
    random.Random(11).shuffle(ms)
    ms = ms[:N_MARKETS]
    with ThreadPoolExecutor(4) as ex:
        rows = [r for rs in ex.map(one, ms) for r in rs]
    d = pd.DataFrame(rows)
    d["cat"] = [category(e or s) for e, s in zip(d.event, d.slug, strict=True)]
    d.to_csv(ROOT / "bond.csv", index=False)
    print(f"markets sampled {len(ms)}, market-horizon rows {len(d)}")
    fav = d[d.p_fav >= BANDS[0]].copy()
    fav["band"] = pd.cut(fav.p_fav, BANDS, right=False)
    g = fav.groupby(["h_days", "band"], observed=True)
    t = pd.DataFrame(
        {
            "n": g.size(),
            "mean_price": g.p_fav.mean(),
            "win_rate": g.won.mean(),
            "losses": g.won.apply(lambda s: int((~s).sum())),
        }
    )
    t["ret_per_trade"] = t.win_rate / t.mean_price - 1
    print(t.round(4).to_markdown())
    print("\nby category, horizon 3d, p_fav >= 0.95")
    c = fav[(fav.h_days == 3) & (fav.p_fav >= 0.95)].groupby("cat")
    ct = pd.DataFrame({"n": c.size(), "mean_price": c.p_fav.mean(), "win_rate": c.won.mean()})
    ct["ret"] = ct.win_rate / ct.mean_price - 1
    print(ct.round(4).to_markdown())


if __name__ == "__main__":
    main()
