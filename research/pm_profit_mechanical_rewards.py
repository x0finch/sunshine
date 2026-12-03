"""What would a small two-sided resting quote earn from liquidity rewards?

    uv run python research/pm_profit_mechanical_rewards.py snapshot   # once per call
    uv run python research/pm_profit_mechanical_rewards.py report     # all snapshots + price moves

`snapshot` lists every market with an active reward allocation, takes the top TOP_N by
rate_per_day, reads their books and scores the resting liquidity already there with the
documented formula (S = ((v - s) / v)^2 per share, min of the two sides, single-sided /3 when
the midpoint is in [0.10, 0.90]). `report` puts a hypothetical quote of QUOTE_USD per
market into each snapshot, averages its share over snapshots, and nets it against an
adverse-selection estimate from one-minute price history.
"""

from __future__ import annotations

import datetime as dt
import glob
import itertools
import json
import pathlib
import statistics
import sys
import time

import pm_profit_mechanical_common as c

TOP_N = 120
TOP_REPORT = 40
MAX_TRADE_PAGES = 20
TRADE_WINDOW_S = 2 * 86400
MARKOUT_S = (300, 3600)
MIN_RATE = 1.0
QUOTE_USD = 1000.0
SINGLE_SIDED_DIVISOR = 3.0
HIST_DAYS = 3
SNAP_GLOB = "rewards_snap_*.json"


def reward_markets() -> list[dict]:
    out, cur = [], None
    today = dt.datetime.now(dt.UTC).date().isoformat()
    while True:
        p = {"order_by": "rate_per_day", "position": "DESC", "page_size": 500}
        if cur:
            p["next_cursor"] = cur
        r = c.get(f"{c.CLOB}/rewards/markets/multi", p)
        if not r or not r.get("data"):
            break
        for m in r.get("data", []):
            rate = sum(
                float(x.get("rate_per_day") or 0)
                for x in m.get("rewards_config") or []
                if (x.get("start_date") or "") <= today <= (x.get("end_date") or "9999")
            )
            if rate > 0:
                m["rate_active"] = rate
                out.append(m)
        cur = r.get("next_cursor")
        last_rates = [
            float(x.get("rate_per_day") or 0) for x in r["data"][-1].get("rewards_config") or []
        ]
        if not cur or cur == "LTE=" or max(last_rates, default=0) < MIN_RATE:
            break
    return out


def adjusted_mid(bids, asks, min_size):
    def first(levels):
        acc = 0.0
        for p, s in levels:
            acc += s
            if acc >= min_size:
                return p
        return levels[-1][0] if levels else None

    b, a = first(bids), first(asks)
    if b is None or a is None:
        return None
    return (a + b) / 2


def score_side(levels, mid, v_cents):
    tot = 0.0
    for p, s in levels:
        d = abs(p - mid) * 100
        if d < v_cents:
            tot += ((v_cents - d) / v_cents) ** 2 * s
    return tot


def snapshot() -> dict:
    ms = reward_markets()
    ms.sort(key=lambda m: -m["rate_active"])
    top = ms[:TOP_N]
    yes_tokens = [
        next(
            (
                t["token_id"]
                for t in m["tokens"]
                if t["outcome"] in ("Yes", m["tokens"][0]["outcome"])
            ),
            None,
        )
        for m in top
    ]
    bk = c.books([t for t in yes_tokens if t])
    rows = []
    for m, tok in zip(top, yes_tokens, strict=False):
        b = bk.get(tok)
        if not b or not b["bids"] or not b["asks"]:
            continue
        v = float(m.get("rewards_max_spread") or 0)
        mn = float(m.get("rewards_min_size") or 0)
        mid = adjusted_mid(b["bids"], b["asks"], mn)
        if mid is None or v <= 0:
            continue
        q1 = score_side([x for x in b["bids"] if x[1] >= mn], mid, v)
        q2 = score_side([x for x in b["asks"] if x[1] >= mn], mid, v)
        rows.append(
            {
                "condition_id": m["condition_id"],
                "question": m["question"],
                "event_slug": m.get("event_slug"),
                "token": tok,
                "rate": m["rate_active"],
                "v_cents": v,
                "min_size": mn,
                "mid": mid,
                "best_bid": b["bids"][0][0],
                "best_ask": b["asks"][0][0],
                "q_bid": q1,
                "q_ask": q2,
                "end_date": m.get("end_date"),
                "volume_24hr": m.get("volume_24hr"),
            }
        )
    snap = {
        "unix": time.time(),
        "n_reward_markets": len(ms),
        "total_rate": sum(m["rate_active"] for m in ms),
        "rows": rows,
    }
    c.save(f"rewards_snap_{int(time.time())}.json", snap)
    return snap


def our_share(row: dict, delta_cents: float, quote_usd: float) -> dict:
    """Two-sided quote at delta from the adjusted mid, same share count on both sides."""
    v, mid = row["v_cents"], row["mid"]
    bid_p = mid - delta_cents / 100
    ask_p = mid + delta_cents / 100
    cap_per_share = bid_p + (1 - ask_p)
    shares = max(quote_usd / cap_per_share, row["min_size"])
    s_us = ((v - delta_cents) / v) ** 2 * shares
    q1, q2 = row["q_bid"], row["q_ask"]
    central_mid = 0.10 <= mid <= 0.90
    others = max(min(q1, q2), max(q1, q2) / SINGLE_SIDED_DIVISOR) if central_mid else min(q1, q2)
    others_low = max(q1, q2) / SINGLE_SIDED_DIVISOR if central_mid else min(q1, q2) / 2
    share = s_us / (s_us + others) if s_us + others > 0 else 0.0
    share_hi = s_us / (s_us + others_low) if s_us + others_low > 0 else 0.0
    return {
        "shares": shares,
        "capital": shares * cap_per_share,
        "share": share,
        "share_hi": share_hi,
    }


def minute_moves(token: str) -> list[float]:
    end = int(time.time())
    h = c.get(
        f"{c.CLOB}/prices-history",
        {"market": token, "startTs": end - HIST_DAYS * 86400, "endTs": end, "fidelity": 1},
    )
    pts = [float(x["p"]) for x in (h or {}).get("history", [])]
    return [abs(b - a) for a, b in itertools.pairwise(pts)], len(pts)


def trades(cid: str, since: float) -> list[dict]:
    out, cursor = [], None
    for _ in range(MAX_TRADE_PAGES):
        params = {"condition": cid, "limit": 500}
        if cursor:
            params["cursor"] = cursor
        r = c.get("https://data-api.polymarket.com/v2/trades", params)
        rows = (r or {}).get("data") or []
        out.extend(x for x in rows if x["timestamp"] >= since)
        pg = (r or {}).get("pagination") or {}
        cursor = pg.get("next_cursor")
        if not rows or not pg.get("has_more") or not cursor or rows[-1]["timestamp"] < since:
            break
    return out


def markout(cid: str) -> dict:
    """Maker P&L per share filled: a taker buy means the maker sold at the trade price."""
    now = time.time()
    tr = trades(cid, now - TRADE_WINDOW_S)
    pts = sorted(
        (
            x["timestamp"],
            x["price"] if x["outcome_index"] == 0 else 1 - x["price"],
            (1 if x["side"] == "BUY" else -1) * (1 if x["outcome_index"] == 0 else -1),
            x["size"],
        )
        for x in tr
    )
    res: dict = {"n_trades": len(pts)}
    if not pts:
        res.update({"taker_shares_day": 0.0, "maker_pnl_5m": None, "maker_pnl_1h": None})
        return res
    span_days = max((now - pts[0][0]) / 86400, 0.25)
    res["taker_shares_day"] = sum(p[3] for p in pts) / span_days
    for h in MARKOUT_S:
        num = den = 0.0
        for t0, y, d, s in pts:
            fut = [y2 for t2, y2, _, _ in pts if t0 + h <= t2 <= t0 + h + 1800]
            if not fut:
                continue
            v = statistics.median(fut)
            num += d * (y - v) * s
            den += s
        res[f"maker_pnl_{'5m' if h == 300 else '1h'}"] = num / den if den else None
    return res


def report() -> dict:
    paths = sorted(glob.glob(str(c.CACHE / SNAP_GLOB)))
    snaps = [json.loads(pathlib.Path(f).read_text()) for f in paths]
    if not snaps:
        raise SystemExit("no snapshots")
    by_cid: dict[str, list] = {}
    for s in snaps:
        for r in s["rows"]:
            by_cid.setdefault(r["condition_id"], []).append(r)
    out = []
    for cid, rs in by_cid.items():
        last = rs[-1]
        # Quote two ticks inside the max spread, or at the existing best levels if those are wider.
        half_spread = (last["best_ask"] - last["best_bid"]) * 50
        for label, delta in (("half_v", last["v_cents"] / 2), ("join_best", max(half_spread, 0.1))):
            if delta >= last["v_cents"]:
                continue
            shares = [our_share(r, delta, QUOTE_USD) for r in rs]
            avg_share = statistics.mean(x["share"] for x in shares)
            avg_hi = statistics.mean(x["share_hi"] for x in shares)
            out.append(
                {
                    "cid": cid,
                    "question": last["question"],
                    "rate": last["rate"],
                    "mid": last["mid"],
                    "v": last["v_cents"],
                    "min_size": last["min_size"],
                    "spread_c": half_spread * 2,
                    "quote": label,
                    "delta_c": delta,
                    "capital": shares[-1]["capital"],
                    "share": avg_share,
                    "reward_day": avg_share * last["rate"],
                    "reward_day_hi": avg_hi * last["rate"],
                    "n_snaps": len(rs),
                    "token": last["token"],
                    "end_date": last["end_date"],
                }
            )
    best = {}
    for r in out:
        if r["cid"] not in best or r["reward_day"] > best[r["cid"]]["reward_day"]:
            best[r["cid"]] = r
    ranked = sorted(best.values(), key=lambda r: -r["reward_day"] / r["capital"])
    for r in ranked[:TOP_REPORT]:
        moves, npts = minute_moves(r["token"])
        days = max(npts / 1440, 1e-9)
        r["hist_minutes"] = npts
        r["big_moves_day"] = sum(1 for m in moves if m * 100 > r["delta_c"]) / days
        mk = markout(r["cid"])
        r.update(mk)
        b = c.books([r["token"]]).get(r["token"]) or {"bids": [], "asks": []}
        lo, hi = r["mid"] - r["delta_c"] / 100 - 1e-9, r["mid"] + r["delta_c"] / 100 + 1e-9
        ahead = (
            sum(s for p_, s in b["bids"] if p_ >= lo) + sum(s for p_, s in b["asks"] if p_ <= hi)
        ) / 2
        our = r["capital"] / max(1 - r["delta_c"] / 50, 0.01)
        r["fill_share"] = our / (our + ahead)
        r["our_fills_day"] = r["taker_shares_day"] * r["fill_share"]
        pnl_1h = r.get("maker_pnl_1h")
        r["adverse_day"] = -r["our_fills_day"] * pnl_1h if pnl_1h is not None else None
        r["net_day"] = r["reward_day"] - r["adverse_day"] if r["adverse_day"] is not None else None
    res = {
        "n_snaps": len(snaps),
        "span_min": (snaps[-1]["unix"] - snaps[0]["unix"]) / 60,
        "n_reward_markets": snaps[-1]["n_reward_markets"],
        "total_rate": snaps[-1]["total_rate"],
        "ranked": ranked,
    }
    c.save("rewards_report.json", res)
    return res


if __name__ == "__main__":
    if sys.argv[1] == "snapshot":
        s = snapshot()
        print(
            dt.datetime.now(dt.UTC).isoformat(),
            "reward markets",
            s["n_reward_markets"],
            "total $/day",
            round(s["total_rate"]),
            "scored",
            len(s["rows"]),
        )
    else:
        r = report()
        print(
            "snapshots",
            r["n_snaps"],
            "span min",
            round(r["span_min"]),
            "reward markets",
            r["n_reward_markets"],
            "total $/day",
            round(r["total_rate"]),
        )

        def f(v, fmt="8.2f"):
            return "    n/a" if v is None else format(v, fmt)

        for x in r["ranked"][:TOP_REPORT]:
            print(
                f"rew={x['reward_day']:7.2f}/d cap={x['capital']:5.0f} rate={x['rate']:5.0f} "
                f"share={x['share']:.2f} mid={x['mid']:.3f} v={x['v']} d={x['delta_c']:.2f} "
                f"spr={x['spread_c']:.1f}c trades={x.get('n_trades')} "
                f"vol/d={f(x.get('taker_shares_day'), '8.0f')} "
                f"fills/d={f(x.get('our_fills_day'), '7.0f')} "
                f"mk5m={f(x.get('maker_pnl_5m'), '.4f')} "
                f"mk1h={f(x.get('maker_pnl_1h'), '.4f')} adv={f(x.get('adverse_day'))} "
                f"net={f(x.get('net_day'))} | {x['question'][:50]}"
            )
