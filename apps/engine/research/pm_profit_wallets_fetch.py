"""Pull per-wallet raw data for every wallet in the sample (all cached on disk).

Per wallet: /user-stats, /user-pnl (daily, full history), the most recent fills
with maker rows (taker_only=false) and the taker-only fills over the same span,
recent closed positions, open positions, structural activity (merge, split,
conversion, rewards, rebates) over 30 days, and four weekly end-of-day position
snapshots for capital in use.
"""

from __future__ import annotations

import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from pm_profit_wallets_http import DATA, get, paged, time_paged

ROOT = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets"
RAW = ROOT / "raw"
RAW.mkdir(parents=True, exist_ok=True)
MAX_FILLS = 3000
DAY = 86400
STRUCTURAL = "MERGE,SPLIT,CONVERSION,REWARD,MAKER_REBATE,TAKER_REBATE,YIELD,REDEEM"


def fetch(wallet: str, now: int) -> str:
    out = RAW / f"{wallet}.json"
    if out.exists():
        return wallet
    rec: dict = {"wallet": wallet}
    rec["stats"] = get(DATA, "/user-stats", {"user": wallet}).get("data")
    pnl = get(DATA, "/user-pnl", {"user": wallet, "interval": "all", "fidelity": "1d"})
    rec["pnl"] = (pnl.get("data") or {}).get("points", []) if isinstance(pnl, dict) else []
    fills = time_paged(
        "/trades", {"user": wallet, "limit": 1000, "taker_only": "false", "end": now}, MAX_FILLS
    )
    rec["fills"] = fills
    if fills:
        lo, hi = min(f["timestamp"] for f in fills), max(f["timestamp"] for f in fills)
        rec["taker_fills"] = time_paged(
            "/trades",
            {"user": wallet, "limit": 1000, "taker_only": "true", "start": lo, "end": hi},
            3 * MAX_FILLS,
        )
    else:
        rec["taker_fills"] = []
    rec["closed"] = paged(
        "/positions",
        {"user": wallet, "status": "CLOSED", "sort_by": "TIMESTAMP", "limit": 1000},
        1000,
    )
    rec["open"] = paged(
        "/positions",
        {"user": wallet, "status": "OPEN", "sort_by": "CURRENT_VALUE", "limit": 500},
        500,
    )
    rec["structural"] = time_paged(
        "/activity",
        {"user": wallet, "type": STRUCTURAL, "limit": 1000, "start": now - 30 * DAY, "end": now},
        3000,
    )
    snaps = {}
    recent = bool(fills) and max(f["timestamp"] for f in fills) >= now - 30 * DAY
    # Snapshots are computed on demand (often ~30 s each), so only for wallets active this month.
    for day in ["2026-11-30", "2026-11-16"] if recent else []:
        body = get(DATA, "/positions/snapshot", {"user": wallet, "date": day, "limit": 1})
        snaps[day] = body.get("summary") if isinstance(body, dict) else None
    rec["snapshots"] = snaps
    rec["value"] = (get(DATA, "/value", {"user": wallet}).get("data") or {}).get("value")
    out.write_text(json.dumps(rec))
    return wallet


def main() -> None:
    sample = json.loads((ROOT / "sample.json").read_text())["sample"]
    now = (
        int(sys.argv[1]) if len(sys.argv) > 1 else 1796169600
    )  # 2026-12-01 00:00 UTC, fixed for caching
    wallets = [e["wallet"] for e in sample]
    done = 0

    def safe(w: str) -> str:
        try:
            return fetch(w, now)
        except Exception as e:
            print("failed", w, repr(e)[:120], flush=True)
            return w

    with ThreadPoolExecutor(6) as ex:
        for _ in ex.map(safe, wallets):
            done += 1
            if done % 20 == 0:
                print(done, "/", len(wallets), flush=True)


if __name__ == "__main__":
    main()
