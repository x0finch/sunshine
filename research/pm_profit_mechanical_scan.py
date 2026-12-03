"""One full scan of live Polymarket books for mechanical opportunities.

    uv run python research/pm_profit_mechanical_scan.py [--refresh-events]

Measures, from executable prices and the sizes at them, with each market's own taker fee:
  1. sum arbitrage in negative-risk events (buy every YES < 1, buy every NO < n-1);
  2. near-certain "bonds" (best ask 0.95-0.995 on one side) with time to the end date;
  4. ladder inconsistencies inside one event (thresholds and deadlines that must be ordered).
Writes research/.cache/pm_profit_mechanical/scan_<unix>.json.
"""

from __future__ import annotations

import datetime as dt
import json
import re
import sys
import time
from collections import defaultdict

import pm_profit_mechanical_common as c

EVENTS_FILE = c.CACHE / "events_latest.json"
EVENTS_MAX_AGE = 1800
BOND_LO, BOND_HI = 0.95, 0.995
BOND_MAX_DAYS = 60
EPS = 1e-9

MONTHS = {
    m: i + 1
    for i, m in enumerate(
        ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    )
}
UP_WORDS = re.compile(
    r"(\b(above|over|more than|at least|or more|higher|greater|exceed|up)\b|\(high\)|\d\+|≥|>|↑)",
    re.I,
)
DOWN_WORDS = re.compile(
    r"(\b(below|under|less than|fewer|lower|dip|drop|fall|down)\b|\(low\)|≤|<|↓)", re.I
)
NUM = re.compile(r"(?<![\w.])\$?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([kKmMbB%]?)")
DATE = re.compile(
    r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d\d))?",
    re.I,
)


def tradeable(m: dict) -> bool:
    return bool(
        m.get("active")
        and not m.get("closed")
        and m.get("acceptingOrders")
        and m.get("enableOrderBook")
    )


def load_events(refresh: bool) -> list[dict]:
    if (
        not refresh
        and EVENTS_FILE.exists()
        and time.time() - EVENTS_FILE.stat().st_mtime < EVENTS_MAX_AGE
    ):
        return json.loads(EVENTS_FILE.read_text())
    ev = c.active_events()
    EVENTS_FILE.write_text(json.dumps(ev))
    return ev


def walk_set(
    legs: list[tuple[list[tuple[float, float]], dict]], payout: float, min_shares: float
) -> dict:
    """Buy the same number of shares on every leg while a full set costs less than `payout`."""
    idx = [0] * len(legs)
    used = [0.0] * len(legs)
    shares = cost = 0.0
    first_unit = None
    while True:
        unit = 0.0
        room = float("inf")
        for k, (asks, mkt) in enumerate(legs):
            if idx[k] >= len(asks):
                return _set_result(shares, cost, payout, first_unit, min_shares)
            p, s = asks[idx[k]]
            unit += p + c.fee_per_share(mkt, p)
            room = min(room, s - used[k])
        if first_unit is None:
            first_unit = unit
        if unit >= payout - EPS:
            break
        shares += room
        cost += unit * room
        for k, (asks, _) in enumerate(legs):
            used[k] += room
            if used[k] >= asks[idx[k]][1] - EPS:
                idx[k] += 1
                used[k] = 0.0
    return _set_result(shares, cost, payout, first_unit, min_shares)


def _set_result(shares, cost, payout, first_unit, min_shares):
    return {
        "first_unit_cost": first_unit,
        "payout": payout,
        "shares": shares,
        "cost": cost,
        "profit": shares * payout - cost,
        "tradeable": shares >= min_shares,
    }


def sum_arb(ev: dict, bk: dict) -> dict | None:
    mkts = [m for m in ev.get("markets", []) if tradeable(m)]
    if len(mkts) < 2:
        return None
    unresolved_untradeable = [
        m for m in ev.get("markets", []) if not m.get("closed") and not tradeable(m)
    ]
    yes_legs, no_legs = [], []
    for m in mkts:
        t = c.tokens(m)
        if len(t) != 2 or t[0] not in bk or t[1] not in bk:
            return None
        yes_legs.append((bk[t[0]]["asks"], m))
        no_legs.append((bk[t[1]]["asks"], m))
    n = len(mkts)
    min_sh = max(float(m.get("orderMinSize") or 5) for m in mkts)
    return {
        "event_id": ev.get("id"),
        "slug": ev.get("slug"),
        "title": ev.get("title"),
        "n": n,
        "augmented": bool(ev.get("negRiskAugmented")),
        "untradeable_open_markets": len(unresolved_untradeable),
        "fee_rates": sorted(
            {
                (m.get("feeSchedule") or {}).get("rate", 0) if m.get("feesEnabled") else 0
                for m in mkts
            }
        ),
        "yes": walk_set(yes_legs, 1.0, min_sh),
        "no": walk_set(no_legs, float(n - 1), min_sh),
        "end": ev.get("endDate"),
    }


def parse_end(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def bonds(events: list[dict], bk: dict, now: dt.datetime) -> list[dict]:
    out = []
    for ev in events:
        for m in ev.get("markets", []):
            if not tradeable(m):
                continue
            end = parse_end(m.get("endDate"))
            if not end:
                continue
            days = (end - now).total_seconds() / 86400
            if days <= 0 or days > BOND_MAX_DAYS:
                continue
            for side, tok in zip(("YES", "NO"), c.tokens(m), strict=False):
                b = bk.get(tok)
                if not b or not b["asks"]:
                    continue
                p0 = b["asks"][0][0]
                if not (BOND_LO <= p0 <= BOND_HI):
                    continue
                levels = []
                for p, s in b["asks"]:
                    if p > BOND_HI:
                        break
                    all_in = p + c.fee_per_share(m, p)
                    levels.append((p, s, all_in))
                depth_usd = sum(p * s for p, s, _ in levels)
                all_in0 = levels[0][2]
                ret = (1 - all_in0) / all_in0
                out.append(
                    {
                        "event": ev.get("title"),
                        "question": m.get("question"),
                        "slug": m.get("slug"),
                        "side": side,
                        "ask": p0,
                        "ask_size": b["asks"][0][1],
                        "all_in": all_in0,
                        "depth_usd_to_0995": depth_usd,
                        "days": days,
                        "ret": ret,
                        "ann_simple": ret * 365 / max(days, 1 / 24),
                        "fee_rate": (m.get("feeSchedule") or {}).get("rate", 0)
                        if m.get("feesEnabled")
                        else 0,
                        "tags": [t.get("slug") for t in ev.get("tags", [])][:6],
                        "uma": m.get("umaResolutionStatuses"),
                    }
                )
    return out


def num_value(txt: str) -> float | None:
    found = NUM.findall(txt)
    if len(found) != 1:
        return None
    raw, suf = found[0]
    v = float(raw.replace(",", ""))
    return v * {"k": 1e3, "m": 1e6, "b": 1e9}.get(suf.lower(), 1.0)


def date_value(txt: str, default_year: int) -> float | None:
    found = DATE.findall(txt)
    if len(found) != 1:
        return None
    mon, day, year = found[0]
    try:
        d = dt.date(int(year) if year else default_year, MONTHS[mon.lower()[:3]], int(day))
    except ValueError:
        return None
    # A deadline without a year that already passed means next year's date.
    if not year and d < dt.date.today() - dt.timedelta(days=7):
        d = d.replace(year=d.year + 1)
    return d.toordinal()


def ladders(events: list[dict], bk: dict, now: dt.datetime) -> tuple[list[dict], int, int]:
    """Pairs A ⊇ B inside one event: buy YES on A and NO on B pays at least 1 in every state."""
    out, n_groups, n_pairs = [], 0, 0
    for ev in events:
        if ev.get("negRisk") or ev.get("enableNegRisk"):
            continue
        mkts = [m for m in ev.get("markets", []) if tradeable(m) and len(c.tokens(m)) == 2]
        if len(mkts) < 2:
            continue
        groups: dict[tuple, list] = defaultdict(list)
        for m in mkts:
            q = m.get("question") or ""
            g = m.get("groupItemTitle") or ""
            d = date_value(q, now.year)
            yes_no = json.loads(m.get("outcomes") or "[]") == ["Yes", "No"]
            if yes_no and d is not None and re.search(r"\b(by|before)\b", q, re.I):
                groups[("date", DATE.sub("#", q))].append((d, m))
                continue
            v = num_value(g) if g else None
            if v is None:
                v = num_value(q)
                tmpl = NUM.sub("#", q)
            else:
                tmpl = NUM.sub("#", q) + "|" + NUM.sub("#", g)
            if v is None:
                continue
            outcomes = json.loads(m.get("outcomes") or "[]")
            if outcomes == ["Over", "Under"]:
                up, down = True, False
            elif outcomes == ["Yes", "No"]:
                text = g + " " + q
                up, down = bool(UP_WORDS.search(text)), bool(DOWN_WORDS.search(text))
            else:
                continue
            if up == down:
                continue
            groups[("up" if up else "down", tmpl)].append((v, m))
        for (kind, _tmpl), items in groups.items():
            if len(items) < 2 or len({v for v, _ in items}) != len(items):
                continue
            n_groups += 1
            items.sort(key=lambda x: x[0])
            for i in range(len(items)):
                for j in range(i + 1, len(items)):
                    lo, hi = items[i][1], items[j][1]
                    # superset A, subset B
                    if kind == "up":
                        a, b = lo, hi  # P(>= lower) >= P(>= higher)
                    else:
                        a, b = hi, lo  # "below higher" ⊇ "below lower"; "by later" ⊇ "by earlier"
                    n_pairs += 1
                    ta, tb = c.tokens(a)[0], c.tokens(b)[1]
                    if ta not in bk or tb not in bk:
                        continue
                    res = walk_set(
                        [(bk[ta]["asks"], a), (bk[tb]["asks"], b)],
                        1.0,
                        max(float(a.get("orderMinSize") or 5), float(b.get("orderMinSize") or 5)),
                    )
                    if res["first_unit_cost"] is not None and res["first_unit_cost"] < 1.0:
                        out.append(
                            {
                                "event": ev.get("title"),
                                "slug": ev.get("slug"),
                                "kind": kind,
                                "superset": a.get("question"),
                                "subset": b.get("question"),
                                "superset_yes_ask": bk[ta]["asks"][0] if bk[ta]["asks"] else None,
                                "subset_no_ask": bk[tb]["asks"][0] if bk[tb]["asks"] else None,
                                **res,
                            }
                        )
    return out, n_groups, n_pairs


def run(refresh: bool) -> dict:
    t0 = time.time()
    now = dt.datetime.now(dt.UTC)
    events = load_events(refresh)
    need: set[str] = set()
    for ev in events:
        mk = [m for m in ev.get("markets", []) if tradeable(m)]
        is_nr = ev.get("negRisk") or ev.get("enableNegRisk")
        for m in mk:
            t = c.tokens(m)
            if len(t) != 2:
                continue
            if is_nr and len(mk) >= 2:
                need.update(t)
                continue
            if not is_nr and len(mk) >= 2:
                need.update(t)
                continue
            bb, ba = m.get("bestBid"), m.get("bestAsk")
            if (ba is not None and float(ba) >= BOND_LO - 0.02) or (
                bb is not None and float(bb) <= 1 - BOND_LO + 0.02
            ):
                need.update(t)
    t_books = time.time()
    bk = c.books(sorted(need))
    t_books = time.time() - t_books
    nr_events = [e for e in events if (e.get("negRisk") or e.get("enableNegRisk"))]
    arbs = [r for r in (sum_arb(e, bk) for e in nr_events) if r]
    bond_rows = bonds(events, bk, now)
    lad, n_groups, n_pairs = ladders(events, bk, now)
    snap = {
        "ts": now.isoformat(),
        "unix": now.timestamp(),
        "n_events": len(events),
        "n_tokens_requested": len(need),
        "n_books": len(bk),
        "books_seconds": t_books,
        "negrisk_events_scanned": len(arbs),
        "arbs": arbs,
        "bonds": bond_rows,
        "ladder_groups": n_groups,
        "ladder_pairs": n_pairs,
        "ladder_violations": lad,
        "seconds": time.time() - t0,
    }
    c.save(f"scan_{int(now.timestamp())}.json", snap)
    return snap


if __name__ == "__main__":
    s = run("--refresh-events" in sys.argv)
    yes_pos = [a for a in s["arbs"] if a["yes"]["profit"] > 0]
    no_pos = [a for a in s["arbs"] if a["no"]["profit"] > 0]
    print(
        f"{s['ts']} events={s['n_events']} books={s['n_books']} ({s['books_seconds']:.0f}s) "
        f"negrisk={s['negrisk_events_scanned']} yes_arb={len(yes_pos)} no_arb={len(no_pos)} "
        f"bonds={len(s['bonds'])} ladder_groups={s['ladder_groups']} pairs={s['ladder_pairs']} "
        f"violations={len(s['ladder_violations'])} total={s['seconds']:.0f}s"
    )
