"""Assign each sampled wallet a behaviour type and summarise types by group.

Rule-based typing (first matching rule wins) so every label can be traced to
measured features. Prints markdown tables; also writes
research/.cache/pm_profit_wallets/typed.csv
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets"

TYPES = {
    "short_crypto_maker": "Maker on short crypto Up/Down markets",
    "short_crypto_taker": "Taker on short crypto Up/Down markets",
    "structural_arb": "Merge/convert arbitrageur (both sides or all outcomes, then merge/convert)",
    "market_maker": "Two-sided market maker (resting quotes, sells as much as buys)",
    "bond_buyer": "Near-certain 'bond' buyer (most buy volume at >= 0.90)",
    "longshot_buyer": "Longshot buyer (most buy volume at <= 0.10)",
    "sports_directional": "Sports/esports bettor (game-day positions, mostly held to the result)",
    "concentrated_directional": (
        "High-conviction directional bettor (profit from few large positions)"
    ),
    "diversified_directional": (
        "Diversified directional trader (many markets, no structural signature)"
    ),
    "no_data": "No fills returned",
}


def assign(r: pd.Series) -> str:
    if not r.get("n_fills"):
        return "no_data"
    maker = r.get("maker_share_usdc", np.nan)
    if r.get("cat_crypto_short", 0) >= 0.5:
        return "short_crypto_maker" if maker >= 0.5 else "short_crypto_taker"
    merges = r.get("n_merge_per_day", 0) + r.get("n_conversion_per_day", 0)
    if merges >= 1 and r.get("both_sides_market_share", 0) >= 0.25:
        return "structural_arb"
    if maker >= 0.6 and r.get("sell_share_usdc", 0) >= 0.25 and r.get("markets_in_window", 0) >= 20:
        return "market_maker"
    if r.get("buy_ge90", 0) >= 0.5:
        return "bond_buyer"
    if r.get("buy_le10", 0) >= 0.4:
        return "longshot_buyer"
    if r.get("cat_sports", 0) + r.get("cat_esports", 0) >= 0.6:
        return "sports_directional"
    conc = max(
        r.get("top1_gain_share", 0) if pd.notna(r.get("top1_gain_share")) else 0,
        r.get("big_win_share", 0) if pd.notna(r.get("big_win_share")) else 0,
    )
    if conc >= 0.25 or (r.get("markets_lifetime") or 0) < 100:
        return "concentrated_directional"
    return "diversified_directional"


def main() -> None:
    d = pd.read_csv(ROOT / "features.csv")
    d["type"] = d.apply(assign, axis=1)
    d["is_winner"] = d.groups.str.contains("winner")
    d["is_mid"] = d.groups.str.contains("mid_earner") & ~d.is_winner
    d["is_loser"] = d.groups.str.contains("loser")
    d["is_pop_earner"] = d.groups.str.contains("pop_earner")
    d["active_30d"] = d.days_since_last_fill.fillna(1e9) <= 30
    d.to_csv(ROOT / "typed.csv", index=False)

    prof = d[d.is_winner | d.is_mid]
    print(
        f"## Sample: {len(d)} wallets; profitable (leaderboard) {len(prof)}, "
        f"of which active in last 30d {int(prof.active_30d.sum())}; "
        f"losers {int(d.is_loser.sum())}; "
        f"population earners {int(d.is_pop_earner.sum())}\n"
    )

    def table(df: pd.DataFrame, pnl_col: str) -> pd.DataFrame:
        tot = df[pnl_col].clip(lower=0).sum()
        g = df.groupby("type")
        out = pd.DataFrame(
            {
                "n": g.size(),
                "profit_share": g[pnl_col].apply(
                    lambda s: s.clip(lower=0).sum() / tot if tot else np.nan
                ),
                "median_life_pnl": g.life_pnl.median(),
                "median_pnl_30d": g.pnl_30d.median(),
                "median_capital": g.capital_proxy.median(),
                "median_roc_30d_ub": g.roc_30d_upper.median(),
                "pos_day_share_90": g.pos_day_share_90.median(),
                "pos_month_share": g.pos_month_share.median(),
                "sharpe_d_90": g.daily_sharpe_90.median(),
                "maker": g.maker_share_usdc.median(),
                "fills_day": g.fills_per_day.median(),
                "hold_h": g.median_hold_h.median(),
                "edge_bps": g.edge_bps_of_volume.median(),
                "income_share": g.income_share_of_pnl.median(),
                "active30": g.active_30d.mean(),
            }
        )
        return out.sort_values("n", ascending=False)

    pd.set_option("display.width", 250)
    pd.set_option("display.max_columns", 30)
    print("### Profitable sample (winners + mid earners), profit share of lifetime PnL\n")
    print(table(prof, "life_pnl").round(3).to_markdown())
    act = prof[prof.active_30d]
    print("\n### Profitable and active in the last 30 days, profit share of 30-day PnL\n")
    print(table(act, "pnl_30d").round(3).to_markdown())
    print("\n### Losers (population, lifetime PnL < -10k)\n")
    los = d[d.is_loser]
    print(
        los.groupby("type")
        .agg(
            n=("wallet", "size"),
            median_life_pnl=("life_pnl", "median"),
            maker=("maker_share_usdc", "median"),
            hold_h=("median_hold_h", "median"),
            fills_day=("fills_per_day", "median"),
        )
        .round(3)
        .to_markdown()
    )
    print("\n### Population earners (lifetime 2k-200k)\n")
    pe = d[d.is_pop_earner]
    print(
        pe.groupby("type")
        .agg(
            n=("wallet", "size"),
            median_life_pnl=("life_pnl", "median"),
            maker=("maker_share_usdc", "median"),
        )
        .round(3)
        .to_markdown()
    )

    print("\n### Feature medians by group (survivorship check)\n")
    feats = [
        "maker_share_usdc",
        "buy_ge90",
        "buy_ge95",
        "buy_le10",
        "buy_mid",
        "buy_wavg_price",
        "sell_share_usdc",
        "both_sides_market_share",
        "multi_market_event_usdc",
        "median_hold_h",
        "fills_per_day",
        "median_fill_usdc",
        "hour_entropy",
        "closed_win_rate",
        "top1_gain_share",
        "cat_crypto_short",
        "cat_sports",
        "cat_esports",
        "cat_politics",
        "cat_weather",
        "edge_bps_of_volume",
        "n_merge_per_day",
        "n_conversion_per_day",
        "usdc_reward_per_day",
        "usdc_maker_rebate_per_day",
    ]
    grp = np.select(
        [d.is_winner, d.is_mid, d.is_loser, d.is_pop_earner],
        ["winner", "mid_earner", "loser", "pop_earner"],
        "other",
    )
    print(d.assign(grp=grp).groupby("grp")[feats].median().T.round(3).to_markdown())
    print("\n### Share of wallets with a behaviour flag, by group\n")
    flags = pd.DataFrame(
        {
            "grp": grp,
            "maker>=0.6": d.maker_share_usdc >= 0.6,
            "bond>=0.5": d.buy_ge90 >= 0.5,
            "longshot>=0.4": d.buy_le10 >= 0.4,
            "short_crypto>=0.5": d.cat_crypto_short >= 0.5,
            "merges>=1/day": (d.n_merge_per_day + d.n_conversion_per_day) >= 1,
            "rewards>0": d.usdc_reward_per_day > 0,
            "sports>=0.6": (d.cat_sports + d.cat_esports) >= 0.6,
            "hold<=24h": d.median_hold_h <= 24,
            "fills/day>=500": d.fills_per_day >= 500,
        }
    )
    print(flags.groupby("grp").mean().T.round(2).to_markdown())
    print("\n### Type counts by group\n")
    print(pd.crosstab(d.type, grp).to_markdown())


if __name__ == "__main__":
    main()
