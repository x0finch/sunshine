"""Summarise every cached scan: counts, dollars and persistence across re-samples.

uv run python research/pm_profit_mechanical_summary.py
"""

from __future__ import annotations

import glob
import itertools
import json
import pathlib
import statistics
from collections import defaultdict

import pm_profit_mechanical_common as c

# Scans before this time used a ladder parser that misread "Thunder" as "under" and
# undated deadlines as this year; their ladder rows are not comparable.
LADDER_FIX_UNIX = 1796184000


def load_scans() -> list[dict]:
    out = []
    for f in sorted(glob.glob(str(c.CACHE / "scan_*.json"))):
        s = json.loads(pathlib.Path(f).read_text())
        out.append(s)
    return out


def persistence(seen: dict[str, list[int]], n_scans: int) -> list[tuple[str, int, int]]:
    """(key, scans present, longest consecutive run)."""
    rows = []
    for k, idx in seen.items():
        idx = sorted(set(idx))
        best = run = 1
        for a, b in itertools.pairwise(idx):
            run = run + 1 if b == a + 1 else 1
            best = max(best, run)
        rows.append((k, len(idx), best))
    return sorted(rows, key=lambda r: (-r[2], -r[1]))


def sum_arb(scans: list[dict]) -> None:
    # Only scans after the ladder fix carry the same arb logic; arb logic never changed.
    seen: dict[str, list[int]] = defaultdict(list)
    detail: dict[str, dict] = {}
    print("== 1. sum arbitrage (complete, non-augmented negative-risk events) ==")
    for i, s in enumerate(scans):
        strict = [a for a in s["arbs"] if not a["augmented"] and a["untradeable_open_markets"] == 0]
        yes = [a for a in strict if a["yes"]["profit"] > 0]
        no = [a for a in strict if a["no"]["profit"] > 0]
        loose = [a for a in s["arbs"] if a["yes"]["profit"] > 0]
        for a in yes:
            seen[f"YES {a['title']}"].append(i)
            detail[f"YES {a['title']}"] = a["yes"]
        for a in no:
            seen[f"NO {a['title']}"].append(i)
            detail[f"NO {a['title']}"] = a["no"]
        print(
            f"{s['ts'][:19]} negrisk={len(s['arbs'])} complete={len(strict)} "
            f"yes_profitable={len(yes)} "
            f"(${sum(a['yes']['profit'] for a in yes):.2f}, "
            f"{sum(a['yes']['shares'] for a in yes):.0f} sets) "
            f"no_profitable={len(no)} (${sum(a['no']['profit'] for a in no):.2f}) "
            f"incomplete_sets_that_look_profitable={len(loose) - len(yes)}"
        )
    best_unit = [
        min(
            (
                a["yes"]["first_unit_cost"]
                for a in s["arbs"]
                if not a["augmented"]
                and a["untradeable_open_markets"] == 0
                and a["yes"]["first_unit_cost"]
            ),
            default=None,
        )
        for s in scans
    ]
    print("best complete YES set cost per scan:", [round(x, 4) for x in best_unit if x])
    for k, n, run in persistence(seen, len(scans))[:15]:
        d = detail[k]
        print(
            f"  present {n}/{len(scans)} scans, longest run {run}: {k[:80]} "
            f"last profit ${d['profit']:.2f} on {d['shares']:.0f} sets"
        )


def ladders(scans: list[dict]) -> None:
    print("== 4. ladder violations ==")
    seen: dict[str, list[int]] = defaultdict(list)
    detail = {}
    fixed = [s for s in scans if s["unix"] >= LADDER_FIX_UNIX]
    for i, s in enumerate(fixed):
        rows = s["ladder_violations"]
        print(
            f"{s['ts'][:19]} groups={s['ladder_groups']} "
            f"pairs={s['ladder_pairs']} violations={len(rows)} "
            f"profit_total=${sum(r['profit'] for r in rows):.2f} >=$5: "
            f"{sum(r['profit'] >= 5 for r in rows)}"
        )
        for r in rows:
            k = f"{r['superset']} || {r['subset']}"
            seen[k].append(i)
            detail[k] = r
    for k, n, run in persistence(seen, len(fixed))[:25]:
        d = detail[k]
        print(
            f"  {n}/{len(fixed)} run {run} ${d['profit']:.2f} "
            f"sh={d['shares']:.0f} unit={d['first_unit_cost']:.4f} | "
            f"{k[:150]}"
        )


def bonds(scans: list[dict]) -> None:
    print("== 2. bonds (latest scan) ==")
    s = scans[-1]
    buckets = defaultdict(list)
    for b in s["bonds"]:
        d = b["days"]
        k = "<1d" if d < 1 else "1-7d" if d < 7 else "7-30d" if d < 30 else "30-60d"
        buckets[k].append(b)
    for k, rows in sorted(buckets.items()):
        ann = sorted(r["ann_simple"] for r in rows)
        print(
            f"  {k}: n={len(rows)} "
            f"depth_to_0.995=${sum(r['depth_usd_to_0995'] for r in rows):,.0f} "
            f""
            f"median simple annualised {statistics.median(ann):.2f}"
        )


def crossvenue() -> None:
    print("== 5. cross-venue ==")
    rows = []
    for f in sorted(glob.glob(str(c.CACHE / "crossvenue_*.jsonl"))):
        rows += [json.loads(line) for line in pathlib.Path(f).read_text().splitlines()]
    if not rows:
        return
    ts = sorted({int(r["ts"] // 60) * 60 for r in rows})
    units = [r["first_unit"] for r in rows if r["first_unit"]]
    prof = [r for r in rows if r["profit"] > 0]
    print(
        f"  samples={len(ts)} rows={len(rows)} "
        f"span_min={(ts[-1] - ts[0]) / 60:.0f} "
        f"pairs={len({r['pm'] for r in rows})} "
        f"min unit={min(units):.4f} "
        f"median={statistics.median(units):.4f} profitable "
        f"rows={len(prof)} "
        f"total ${sum(r['profit'] for r in prof):.2f}"
    )
    for r in sorted(prof, key=lambda r: -r["profit"])[:10]:
        print(
            f"   {r['pm']} PM {r['pm_team']}@{r['pm_ask']} + K "
            f"{r['k_team']}@{r['k_ask']} unit={r['first_unit']:.4f} "
            f"sh={r['shares']:.0f} ${r['profit']:.2f}"
        )


if __name__ == "__main__":
    scans = load_scans()
    print("scans:", len(scans), scans[0]["ts"], "->", scans[-1]["ts"])
    sum_arb(scans)
    ladders(scans)
    bonds(scans)
    crossvenue()
