"""Build the wallet sample: leaderboard winners plus a population contrast set.

Winners: top of the PnL board over day/week/month/all, top of each category's
month board, and a random draw from month ranks 300-1000 ("mid-size earners").
Contrast: wallets found as holders of recently resolved markets and in the
global trade feed, looked up with /user-stats, from which the biggest losers
and a random set of small/mid earners are drawn.

Writes research/.cache/pm_profit_wallets/sample.json
"""

from __future__ import annotations

import json
import random
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from pm_profit_wallets_http import DATA, GAMMA, get, paged

OUT = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets" / "sample.json"
CATEGORIES = ["crypto", "sports", "politics", "esports", "weather", "finance", "culture", "tech"]
rng = random.Random(7)


def board(period: str, category: str = "overall", limit: int = 1000) -> list[dict]:
    return paged(
        "/leaderboard", {"time_period": period, "category": category, "limit": limit}, limit
    )


def main() -> None:
    sample: dict[str, dict] = {}

    def add(wallet: str, group: str, info: dict) -> None:
        w = wallet.lower()
        entry = sample.setdefault(w, {"wallet": w, "groups": [], "boards": {}})
        if group not in entry["groups"]:
            entry["groups"].append(group)
        entry["boards"].update(info)

    boards = {p: board(p) for p in ["day", "week", "month", "all"]}
    for period, take in [("all", 60), ("month", 60), ("week", 30), ("day", 20)]:
        for r in boards[period][:take]:
            add(r["user_id"], "winner", {f"{period}_rank": r["rank"], f"{period}_pnl": r["pnl"]})
    for r in rng.sample(boards["month"][300:1000], 50):
        add(r["user_id"], "mid_earner", {"month_rank": r["rank"], "month_pnl": r["pnl"]})
    for cat in CATEGORIES:
        for r in board("month", cat, 15):
            add(
                r["user_id"],
                "winner",
                {f"month_{cat}_rank": r["rank"], f"month_{cat}_pnl": r["pnl"]},
            )

    # Population contrast: holders of recently closed, liquid markets across categories.
    markets = get(
        GAMMA,
        "/markets",
        {
            "closed": "true",
            "limit": 500,
            "order": "closedTime",
            "ascending": "false",
            "volume_num_min": 20000,
        },
    )
    markets = markets if isinstance(markets, list) else []
    rng.shuffle(markets)
    pool: set[str] = set()
    for m in markets[:60]:
        body = get(DATA, "/holders", {"condition": m["conditionId"], "limit": 60})
        for tok in body.get("data", []) if isinstance(body, dict) else []:
            for h in tok.get("holders", []):
                pool.add(h["proxy_wallet"].lower())
    for r in paged("/trades", {"limit": 1000}, 4000):
        pool.add(r["proxy_wallet"].lower())
    pool -= set(sample)
    pool_list = sorted(pool)
    rng.shuffle(pool_list)
    pool_list = pool_list[:1500]

    def stats(w: str) -> tuple[str, dict | None]:
        body = get(DATA, "/user-stats", {"user": w})
        return w, (body.get("data") if isinstance(body, dict) else None)

    with ThreadPoolExecutor(4) as ex:
        pop = [(w, s) for w, s in ex.map(stats, pool_list) if s and s.get("all_time_pnl")]
    population = [
        {
            "wallet": w,
            "pnl": s["all_time_pnl"]["economic_pnl"]
            if s["all_time_pnl"]["economic_pnl"] is not None
            else s["all_time_pnl"]["realized_pnl"],
            "markets": s["trades"],
            "volume_usdc": s["all_time_pnl"]["volume_usdc"],
        }
        for w, s in pop
    ]
    losers = sorted([p for p in population if p["pnl"] < -10_000], key=lambda p: p["pnl"])[:50]
    for p in losers:
        add(p["wallet"], "loser", {"pop_pnl": p["pnl"]})
    mids = [p for p in population if 2_000 <= p["pnl"] <= 200_000]
    for p in rng.sample(mids, min(30, len(mids))):
        add(p["wallet"], "pop_earner", {"pop_pnl": p["pnl"]})

    OUT.write_text(
        json.dumps(
            {
                "sample": list(sample.values()),
                "population": population,
                "boards_top": {k: v[:1000] for k, v in boards.items()},
            }
        )
    )
    groups: dict[str, int] = {}
    for e in sample.values():
        for g in e["groups"]:
            groups[g] = groups.get(g, 0) + 1
    print(len(sample), groups, "population", len(population), "losers", len(losers))


if __name__ == "__main__":
    main()
