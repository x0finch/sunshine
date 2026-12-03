"""Turn each wallet's raw pull into one row of behavioural features.

Writes research/.cache/pm_profit_wallets/features.csv
Everything here is MEASURED from the public data; the typology comes later.
"""

from __future__ import annotations

import csv
import itertools
import json
import math
import re
import statistics as st
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets"
RAW = ROOT / "raw"
DAY = 86400
NOW = 1796169600

ESPORTS = re.compile(r"^(cs2|csgo|dota2|val|lol|pgl|r6|ow|rl|cod|esl|blast|iem)-")
GAME = re.compile(r"^[a-z0-9]{2,9}-[a-z0-9]+-[a-z0-9]+(-[a-z0-9]+)?-\d{4}-\d{2}-\d{2}")
CRYPTO_SHORT = re.compile(r"(updown|up-or-down)")
CRYPTO = re.compile(
    r"(bitcoin|btc|ethereum|eth-|solana|xrp|doge|crypto|token|coin|hyperliquid|hype-|megaeth|airdrop|fdv|"
    r"microstrategy|implied-volatility)"
)
SPORTS = re.compile(
    r"(nba|nfl|mlb|nhl|epl|ucl|uefa|fifa|world-cup|la-liga|laliga|serie-a|bundesliga|ligue|mls|ncaa|"
    r"cfb|cbb|ufc|boxing|tennis|atp|wta|golf|pga|masters|f1|grand-prix|cricket|ipl|super-bowl|"
    r"champion|mvp|heisman|stanley-cup|world-series|finals|playoffs|premier-league|olympic|"
    r"-vs-|spread|o-u|ballon)"
)
WEATHER = re.compile(r"(temperature|weather|rain|snow|hurricane|precipitation|climate)")
POLITICS = re.compile(
    r"(election|president|senate|house|governor|mayor|prime-minister|parliament|nominee|"
    r"democrat|republican|trump|biden|vance|newsom|approval|cabinet|impeach|party|vote|"
    r"chancellor|congress|supreme-court|speaker|primary|poll)"
)
GEO = re.compile(
    r"(war|ceasefire|invade|invasion|russia|ukraine|israel|iran|gaza|china|taiwan|strike|nato|"
    r"blockade|venezuela|leader-end|missile|nuclear|maduro|putin|zelensky|khamenei)"
)
FINANCE = re.compile(
    r"(fed-|fed-decision|interest-rate|rates|cpi|inflation|gdp|recession|sp-500|s-p-500|nasdaq|"
    r"stock|ipo|market-cap|earnings|oil|gold|largest-company|richest|tariff|unemployment|jobs)"
)
CULTURE = re.compile(
    r"(tweets|truth-social|mention|say|oscars|grammy|emmy|golden-globe|box-office|movie|album|"
    r"spotify|youtube|tiktok|time-person|searched|google|game-awards|bond-actor|celebrity|"
    r"ai-model|openai|gpt|gemini|anthropic|apple|tesla|elon|musk|launch)"
)


def category(slug: str, title: str) -> str:
    s = slug.lower()
    if CRYPTO_SHORT.search(s):
        return "crypto_short"
    if ESPORTS.match(s):
        return "esports"
    if GAME.match(s):
        return "sports"
    if WEATHER.search(s):
        return "weather"
    if CRYPTO.search(s):
        return "crypto_other"
    if FINANCE.search(s):
        return "finance"
    if GEO.search(s):
        return "geopolitics"
    if POLITICS.search(s):
        return "politics"
    if SPORTS.search(s):
        return "sports"
    if CULTURE.search(s):
        return "culture_tech"
    return "other"


CATS = [
    "crypto_short",
    "crypto_other",
    "sports",
    "esports",
    "politics",
    "geopolitics",
    "finance",
    "weather",
    "culture_tech",
    "other",
]


def fkey(f: dict) -> tuple:
    return (
        f["transaction_hash"],
        f["token_id"],
        f["side"],
        round(f["size"], 6),
        round(f["price"], 6),
    )


def safe_div(a: float, b: float) -> float:
    return a / b if b else float("nan")


def pnl_metrics(points: list[dict]) -> dict:
    out: dict = {}
    pts = [
        p for p in points if p.get("economic_pnl") is not None or p.get("position_pnl") is not None
    ]
    if len(pts) < 2:
        return out

    def val(p: dict) -> float:
        return p["economic_pnl"] if p.get("economic_pnl") is not None else p["position_pnl"]

    series = [(p["timestamp"], val(p)) for p in pts]
    daily = [b[1] - a[1] for a, b in itertools.pairwise(series)]
    last90 = daily[-90:]
    out["pnl_days"] = len(daily)
    out["pos_day_share_90"] = safe_div(sum(d > 0 for d in last90), sum(d != 0 for d in last90))
    out["daily_sharpe_90"] = (
        (st.mean(last90) / st.pstdev(last90))
        if len(last90) > 5 and st.pstdev(last90)
        else float("nan")
    )
    end = series[-1][1]
    out["pnl_30d"] = end - next(
        (v for t, v in reversed(series) if t <= series[-1][0] - 30 * DAY), series[0][1]
    )
    out["pnl_90d"] = end - next(
        (v for t, v in reversed(series) if t <= series[-1][0] - 90 * DAY), series[0][1]
    )
    peak, mdd = -math.inf, 0.0
    for _, v in series:
        peak = max(peak, v)
        mdd = max(mdd, peak - v)
    out["max_drawdown_usd"] = mdd
    # Monthly profit steadiness: share of calendar 30-day blocks with positive PnL.
    blocks = [series[i][1] - series[max(0, i - 30)][1] for i in range(30, len(series), 30)]
    out["pos_month_share"] = (
        safe_div(sum(b > 0 for b in blocks), len(blocks)) if blocks else float("nan")
    )
    out["n_months"] = len(blocks)
    return out


def features(rec: dict) -> dict:
    row: dict = {"wallet": rec["wallet"]}
    stats = rec.get("stats") or {}
    atp = stats.get("all_time_pnl") or {}
    row["markets_lifetime"] = stats.get("trades")
    row["biggest_win"] = stats.get("biggest_win")
    row["age_days"] = (NOW - stats["join_date"]) / DAY if stats.get("join_date") else float("nan")
    for k in [
        "economic_pnl",
        "realized_pnl",
        "unrealized_pnl",
        "maker_rebate",
        "taker_rebate",
        "reward_income",
        "yield_income",
        "wallet_income",
        "fees",
        "volume_usdc",
        "trade_count",
        "realized_lp_pnl",
    ]:
        row[k] = atp.get(k)
    eco = (
        atp.get("economic_pnl") if atp.get("economic_pnl") is not None else atp.get("position_pnl")
    )
    row["life_pnl"] = eco
    row["edge_bps_of_volume"] = safe_div(eco or 0, atp.get("volume_usdc") or 0) * 1e4
    row["income_share_of_pnl"] = (
        safe_div(atp.get("wallet_income") or 0, abs(eco)) if eco else float("nan")
    )
    row["big_win_share"] = (
        safe_div(stats.get("biggest_win") or 0, eco) if eco and eco > 0 else float("nan")
    )
    row.update(pnl_metrics(rec.get("pnl") or []))

    fills = rec.get("fills") or []
    taker = list(map(fkey, rec.get("taker_fills") or []))
    row["n_fills"] = len(fills)
    if fills:
        ts = sorted(f["timestamp"] for f in fills)
        span = max(ts[-1] - ts[0], 3600) / DAY
        row["fill_span_days"] = span
        row["days_since_last_fill"] = (NOW - ts[-1]) / DAY
        row["fill_window_start"] = ts[0]
        row["fills_per_day"] = len(fills) / span
        usd = [f["size"] * f["price"] for f in fills]
        tot = sum(usd)
        row["usdc_per_day"] = tot / span
        row["median_fill_usdc"] = st.median(usd)
        left = Counter(taker)
        is_taker = []
        for f in fills:
            k = fkey(f)
            is_taker.append(left[k] > 0)
            left[k] -= 1
        row["maker_share_usdc"] = 1 - safe_div(
            sum(u for u, t in zip(usd, is_taker, strict=True) if t), tot
        )
        row["sell_share_usdc"] = safe_div(
            sum(u for u, f in zip(usd, fills, strict=True) if f["side"] == "SELL"), tot
        )
        buys = [(f["price"], f["size"] * f["price"]) for f in fills if f["side"] == "BUY"]
        bt = sum(u for _, u in buys)
        row["buy_ge90"] = safe_div(sum(u for p, u in buys if p >= 0.90), bt)
        row["buy_ge95"] = safe_div(sum(u for p, u in buys if p >= 0.95), bt)
        row["buy_le10"] = safe_div(sum(u for p, u in buys if p <= 0.10), bt)
        row["buy_mid"] = safe_div(sum(u for p, u in buys if 0.35 <= p <= 0.65), bt)
        row["buy_wavg_price"] = safe_div(sum(p * u for p, u in buys), bt)
        cat_usd: Counter = Counter()
        for f, u in zip(fills, usd, strict=True):
            cat_usd[category(f.get("event_slug") or f.get("slug") or "", f.get("title") or "")] += u
        for c in CATS:
            row[f"cat_{c}"] = safe_div(cat_usd[c], tot)
        row["top_cat"] = cat_usd.most_common(1)[0][0]
        markets = {f["condition_id"] for f in fills}
        events: dict[str, set] = defaultdict(set)
        for f in fills:
            events[f["event_slug"]].add(f["condition_id"])
        row["markets_in_window"] = len(markets)
        row["events_in_window"] = len(events)
        multi = {e for e, ms in events.items() if len(ms) >= 3}
        row["multi_market_event_usdc"] = safe_div(
            sum(u for f, u in zip(fills, usd, strict=True) if f["event_slug"] in multi), tot
        )
        sides: dict[str, set] = defaultdict(set)
        for f in fills:
            if f["side"] == "BUY":
                sides[f["condition_id"]].add(f["outcome_index"])
        row["both_sides_market_share"] = safe_div(
            sum(len(s) >= 2 for s in sides.values()), len(sides)
        )
        hours = Counter((t // 3600) % 24 for t in ts)
        p = [hours[h] / len(ts) for h in range(24)]
        enough = span >= 3  # a burst of a few hours says nothing about daily rhythm
        row["hour_entropy"] = (
            -sum(x * math.log(x) for x in p if x) / math.log(24) if enough else float("nan")
        )
        hour_slots = {t // 3600 for t in ts}
        row["active_hour_frac"] = (
            len(hour_slots) / max(1, math.ceil((ts[-1] - ts[0]) / 3600)) if enough else float("nan")
        )
        gaps = [b - a for a, b in itertools.pairwise(ts) if b > a]
        row["median_gap_s"] = st.median(gaps) if gaps else float("nan")

    closed = rec.get("closed") or []
    if closed:
        holds = [
            (c["last_event_at"] - c["first_entry_at"]) / 3600
            for c in closed
            if c.get("first_entry_at")
            and c.get("last_event_at")
            and c["last_event_at"] >= c["first_entry_at"]
        ]
        row["n_closed"] = len(closed)
        row["median_hold_h"] = st.median(holds) if holds else float("nan")
        pnls = [c["realized_pnl"] for c in closed]
        gains = sorted((x for x in pnls if x > 0), reverse=True)
        row["closed_win_rate"] = safe_div(sum(x > 0 for x in pnls), sum(x != 0 for x in pnls))
        row["closed_pnl_sum"] = sum(pnls)
        row["top1_gain_share"] = safe_div(gains[0], sum(gains)) if gains else float("nan")
        row["top10pct_gain_share"] = (
            safe_div(sum(gains[: max(1, len(gains) // 10)]), sum(gains)) if gains else float("nan")
        )
        row["median_position_cost"] = st.median([c["entry_cost_usdc"] for c in closed])
        row["closed_avg_entry_wavg"] = safe_div(
            sum(c["avg_price"] * c["entry_cost_usdc"] for c in closed),
            sum(c["entry_cost_usdc"] for c in closed),
        )
    opens = rec.get("open") or []
    row["open_mergeable_share"] = (
        safe_div(sum(bool(o.get("mergeable")) for o in opens), len(opens))
        if opens
        else float("nan")
    )

    struct = rec.get("structural") or []
    if struct:
        span_s = max(
            30 * DAY
            if len(struct) < 3000
            else (max(s["timestamp"] for s in struct) - min(s["timestamp"] for s in struct)),
            DAY,
        )
    else:
        span_s = 30 * DAY
    for t in ["MERGE", "SPLIT", "CONVERSION", "REWARD", "MAKER_REBATE", "TAKER_REBATE", "REDEEM"]:
        items = [s for s in struct if s["type"] == t]
        row[f"n_{t.lower()}_per_day"] = len(items) / (span_s / DAY)
        row[f"usdc_{t.lower()}_per_day"] = sum(s.get("usdc_size") or 0 for s in items) / (
            span_s / DAY
        )

    snaps = [s for s in (rec.get("snapshots") or {}).values() if s]
    if snaps:
        open_vals = [s["value_by_source"]["mark"] + s["value_by_source"]["basis"] for s in snaps]
        row["capital_open_mean"] = st.mean(open_vals)
        row["capital_open_max"] = max(open_vals)
    row["value_now"] = rec.get("value")
    row["open_unresolved_value"] = sum(
        o.get("current_value") or 0
        for o in opens
        if not o.get("redeemable") and 0.005 < (o.get("current_price") or 0) < 0.995
    )
    cap = max(row.get("capital_open_mean") or 0, row["open_unresolved_value"])
    row["capital_proxy"] = cap
    row["roc_30d_upper"] = safe_div(row.get("pnl_30d") or 0, cap) if cap > 1000 else float("nan")
    return row


def main() -> None:
    sample = {e["wallet"]: e for e in json.loads((ROOT / "sample.json").read_text())["sample"]}
    rows = []
    for f in sorted(RAW.glob("*.json")):
        rec = json.loads(f.read_text())
        row = features(rec)
        e = sample.get(rec["wallet"], {})
        row["groups"] = "+".join(e.get("groups", []))
        for k, v in e.get("boards", {}).items():
            if k in (
                "all_pnl",
                "month_pnl",
                "week_pnl",
                "day_pnl",
                "all_rank",
                "month_rank",
                "pop_pnl",
            ):
                row[k] = v
        rows.append(row)
    keys = sorted({k for r in rows for k in r}, key=lambda k: (k not in ("wallet", "groups"), k))
    with (ROOT / "features.csv").open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=keys)
        w.writeheader()
        w.writerows(rows)
    print(len(rows), "rows")


if __name__ == "__main__":
    main()
