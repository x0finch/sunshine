"""Size the liquidity-reward pool and the reward income the sample actually booked.

Reads the CLOB's public /rewards/markets/current (every market with an active
reward configuration) and the cached wallet features.
"""

from __future__ import annotations

from pathlib import Path

import pandas as pd
from pm_profit_wallets_http import get

CLOB = "https://clob.polymarket.com"
ROOT = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets"


def main() -> None:
    rows: list[dict] = []
    cursor = ""
    while True:
        body = get(CLOB, "/rewards/markets/current", {"next_cursor": cursor} if cursor else None)
        rows.extend(body.get("data", []))
        cursor = body.get("next_cursor") or ""
        if (
            not cursor or cursor == "LTE=" or not body.get("data")
        ):  # "LTE=" is the CLOB's end marker
            break
    m = pd.DataFrame(
        [
            {
                "condition_id": r["condition_id"],
                "daily": r.get("total_daily_rate") or 0,
                "max_spread_c": r.get("rewards_max_spread"),
                "min_size": r.get("rewards_min_size"),
            }
            for r in rows
        ]
    )
    print(f"markets with active rewards: {len(m)}; total pool per day: {m.daily.sum():,.0f} USDC")
    print(m.daily.describe(percentiles=[0.5, 0.9, 0.99]).round(2).to_string())
    print("pool share in top 50 markets:", round(m.daily.nlargest(50).sum() / m.daily.sum(), 3))
    print(
        "median max spread (cents):",
        m.max_spread_c.median(),
        "median min size (shares):",
        m.min_size.median(),
    )

    d = (
        pd.read_csv(ROOT / "typed.csv")
        if (ROOT / "typed.csv").exists()
        else pd.read_csv(ROOT / "features.csv")
    )
    d["reward_share"] = d.reward_income / d.life_pnl.where(d.life_pnl > 0)
    d["rebate_share"] = d.maker_rebate / d.life_pnl.where(d.life_pnl > 0)
    win = d[d.groups.str.contains("winner|mid_earner")]
    print("\nprofitable sample: lifetime reward income (USDC)")
    print(win.reward_income.describe(percentiles=[0.5, 0.9, 0.99]).round(0).to_string())
    print(
        "wallets with reward income > 10% of lifetime PnL:",
        int((win.reward_share > 0.1).sum()),
        "of",
        len(win),
    )
    print(
        "wallets with maker rebates > 10% of lifetime PnL:",
        int((win.rebate_share > 0.1).sum()),
        "of",
        len(win),
    )
    top = win.assign(inc=win.reward_income.fillna(0) + win.maker_rebate.fillna(0)).nlargest(
        10, "inc"
    )
    cols = [
        "wallet",
        "type",
        "life_pnl",
        "reward_income",
        "maker_rebate",
        "fees",
        "volume_usdc",
        "maker_share_usdc",
    ]
    print(top[[c for c in cols if c in top]].round(0).to_markdown(index=False))


if __name__ == "__main__":
    main()
