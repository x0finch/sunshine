"""Weekend short put (WKPT) on real Deribit and OKX data.

Every Friday at 18:00 UTC, sell the put expiring that Sunday at 08:00 UTC (the venues'
daily expiry, 38 hours later) whose delta is closest to -0.25, sized at 100% of equity in
BTC notional, coin-margined, held to settlement, no hedge. Equity is in BTC.

Prices:
- Deribit: the mark implied volatility of each Sunday put, taken from the mark price
  carried by its trades between 16:00 and 20:00, interpolated across strikes for the
  strikes that did not trade, applied at the 18:00 index. Deribit publishes no historical
  order book, so selling at the bid is approximated by the median discount to mark of
  real taker sells of comparable puts.
- OKX: the real order book at 18:00. "Mid" prices at the midpoint; "bid" walks the bid
  side for the whole size and sells only what the book holds.

Fees (per BTC of notional): 0.03% of the underlying, capped at 12.5% of the premium.
Daily options pay no exercise or delivery fee on either venue (per the venues' fee pages
as summarized by third parties; not checked against an account).

Settlement: Deribit's published delivery price; OKX's published settlement price where
the venue still serves it (last three months), else the mean of the 1-minute index opens
from 07:30 to 08:00, which matched the published price within about 0.1% when checked.

Usage: uv run python research/wkpt_backtest.py [markdown-output-path]
"""

from __future__ import annotations

import datetime as dt
import itertools
import json
import math
import pathlib
import statistics
import sys
from collections import defaultdict
from dataclasses import dataclass, field

CACHE = pathlib.Path(__file__).parent / ".cache" / "wkpt"
TARGET_DELTA = -0.25
FEE_RATE = 0.0003
FEE_CAP = 0.125
HOURS_TO_EXPIRY = 38
YEARS = HOURS_TO_EXPIRY / (365 * 24)
OKX_LOT_BTC = 0.01  # ctMult 0.01 x lotSz 1, read from the live instrument definition
DERIBIT_LOT_BTC = 0.1  # Deribit's minimum BTC option amount


def cdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def put_usd(s: float, k: float, t: float, iv: float) -> float:
    d1 = (math.log(s / k) + 0.5 * iv * iv * t) / (iv * math.sqrt(t))
    d2 = d1 - iv * math.sqrt(t)
    return k * cdf(-d2) - s * cdf(-d1)


def put_delta(s: float, k: float, t: float, iv: float) -> float:
    d1 = (math.log(s / k) + 0.5 * iv * iv * t) / (iv * math.sqrt(t))
    return cdf(d1) - 1


def implied_vol(price_btc: float, s: float, k: float, t: float) -> float | None:
    """Volatility at which the put is worth `price_btc` BTC at spot `s`."""
    target = price_btc * s
    intrinsic = max(k - s, 0.0)
    if target <= intrinsic + 1e-9:
        return None
    lo, hi = 0.01, 10.0
    if put_usd(s, k, t, hi) < target:
        return None
    for _ in range(80):
        mid = (lo + hi) / 2
        if put_usd(s, k, t, mid) < target:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def fee(premium_btc: float) -> float:
    return min(FEE_RATE, FEE_CAP * premium_btc)


def interp(points: list[tuple[float, float]], x: float) -> float:
    points = sorted(points)
    if x <= points[0][0]:
        return points[0][1]
    if x >= points[-1][0]:
        return points[-1][1]
    for (x0, y0), (x1, y1) in itertools.pairwise(points):
        if x0 <= x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    raise AssertionError


@dataclass
class Quote:
    """One week's chosen put: everything a scenario needs to price the sale."""

    friday: dt.date
    spot: float
    strike: float
    iv: float
    delta: float
    mark: float  # BTC per BTC notional: Deribit mark, OKX mid
    settle: float
    bids: list[tuple[float, float]] = field(default_factory=list)  # OKX only, price/contracts
    bid_discount: float | None = None  # Deribit only


# ---------------------------------------------------------------- Deribit


def deribit_quotes() -> tuple[list[Quote], dict]:
    delivery = json.loads((CACHE / "deribit_delivery.json").read_text())
    instruments = json.loads((CACHE / "deribit_instruments.json").read_text())
    by_expiry: dict[str, set[float]] = defaultdict(set)
    for name, _created, _expiry in instruments:
        _, expiry, strike, kind = name.split("-")
        if kind == "P":
            by_expiry[expiry].add(float(strike))
    quotes, skipped = [], defaultdict(list)
    discounts: list[float] = []
    files = sorted((CACHE / "deribit").glob("*.json"))
    weekly: dict[dt.date, tuple] = {}
    for path in files:
        friday = dt.date.fromisoformat(path.stem)
        sunday = friday + dt.timedelta(days=2)
        code = f"{sunday.day}{sunday:%b%y}".upper()
        rows = json.loads(path.read_text())
        entry = dt.datetime.combine(friday, dt.time(18), dt.UTC).timestamp() * 1000
        near = [r for r in rows if abs(r[1] - entry) <= 600_000]
        if not near:
            near = sorted(rows, key=lambda r: abs(r[1] - entry))[:20]
        if not near:
            skipped["no trades"].append(friday)
            continue
        spot = statistics.median(r[4] for r in near)
        settle = delivery.get(str(sunday))
        strikes = sorted(by_expiry.get(code, ()))
        if not strikes or settle is None:
            skipped["no Sunday expiry listed" if not strikes else "no delivery price"].append(
                friday
            )
            continue
        smile: dict[float, tuple[float, float]] = {}  # strike -> (distance to 18:00, iv)
        for name, ts, price, mark, index, _iv, direction, _amount in rows:
            _, expiry, strike_s, kind = name.split("-")
            if expiry != code or kind != "P":
                continue
            strike = float(strike_s)
            t = YEARS + (entry - ts) / 3_600_000 / (365 * 24)
            vol = implied_vol(mark, index, strike, t)
            if vol is None:
                continue
            gap = abs(ts - entry)
            if strike not in smile or gap < smile[strike][0]:
                smile[strike] = (gap, vol)
            if direction == "sell" and mark > 0:
                d = put_delta(index, strike, t, vol)
                if -0.35 <= d <= -0.15:
                    discounts.append((mark - price) / mark)
        if len(smile) < 2:
            skipped["fewer than two Sunday puts traded"].append(friday)
            continue
        points = [(k, v[1]) for k, v in smile.items()]
        best = None
        for k in strikes:
            if k >= spot:
                continue
            vol = interp(points, k)
            d = put_delta(spot, k, YEARS, vol)
            if best is None or abs(d - TARGET_DELTA) < abs(best[2] - TARGET_DELTA):
                best = (k, vol, d)
        if best is None:
            skipped["no OTM strike"].append(friday)
            continue
        k, vol, d = best
        weekly[friday] = (spot, k, vol, d, put_usd(spot, k, YEARS, vol) / spot, settle)
    discount = statistics.median(discounts) if discounts else 0.0
    for friday, (spot, k, vol, d, mark, settle) in sorted(weekly.items()):
        quotes.append(Quote(friday, spot, k, vol, d, mark, settle, bid_discount=discount))
    info = {
        "fridays": len(files),
        "skipped": {k: len(v) for k, v in skipped.items()},
        "skipped_dates": {k: [str(x) for x in v] for k, v in skipped.items()},
        "bid_discount": discount,
        "bid_discount_n": len(discounts),
    }
    return quotes, info


# ---------------------------------------------------------------- OKX


def okx_settlement(friday: dt.date, index: dict[str, float], published: dict[str, float]):
    expiry = dt.datetime.combine(friday + dt.timedelta(days=2), dt.time(8), dt.UTC)
    stamp = str(int(expiry.timestamp() * 1000))
    if stamp in published:
        return published[stamp]
    start = int((expiry - dt.timedelta(minutes=30)).timestamp() * 1000)
    xs = [v for k, v in index.items() if start <= int(k) < int(stamp)]
    return statistics.mean(xs) if len(xs) >= 25 else None


def okx_quotes() -> tuple[list[Quote], dict]:
    published = json.loads((CACHE / "okx_settlements.json").read_text())
    quotes, skipped = [], defaultdict(list)
    files = sorted((CACHE / "okx").glob("*.json"))
    one_sided = 0
    for path in files:
        friday = dt.date.fromisoformat(path.stem)
        data = json.loads(path.read_text())
        index_path = CACHE / "okx_index" / path.name
        if data.get("missing") or not index_path.exists():
            skipped["no archive"].append(friday)
            continue
        index = json.loads(index_path.read_text())
        entry = str(int(dt.datetime.combine(friday, dt.time(18), dt.UTC).timestamp() * 1000))
        if entry not in index:
            skipped["no index"].append(friday)
            continue
        spot = index[entry]
        settle = okx_settlement(friday, index, published)
        if not data["listed_sunday"]:
            skipped["no Sunday expiry listed"].append(friday)
            continue
        if settle is None:
            skipped["no settlement"].append(friday)
            continue
        best = None
        for inst, book in data["books"].items():
            strike = float(inst.split("-")[3])
            if strike >= spot or not book["bids"] or not book["asks"]:
                one_sided += 1
                continue
            mid = (book["bids"][0][0] + book["asks"][0][0]) / 2
            vol = implied_vol(mid, spot, strike, YEARS)
            if vol is None:
                continue
            d = put_delta(spot, strike, YEARS, vol)
            if best is None or abs(d - TARGET_DELTA) < abs(best[3] - TARGET_DELTA):
                best = (strike, mid, vol, d, book["bids"])
        if best is None:
            skipped["no two-sided OTM put"].append(friday)
            continue
        strike, mid, vol, d, bids = best
        quotes.append(
            Quote(friday, spot, strike, vol, d, mid, settle, bids=[tuple(b) for b in bids])
        )
    info = {
        "fridays": len(files),
        "skipped": {k: len(v) for k, v in skipped.items()},
        "skipped_dates": {k: [str(x) for x in v] for k, v in skipped.items()},
        "one_sided_or_itm_books": one_sided,
    }
    return quotes, info


# ---------------------------------------------------------------- simulation


def run(quotes: list[Quote], venue: str, scenario: str) -> dict:
    lot = OKX_LOT_BTC if venue == "okx" else DERIBIT_LOT_BTC
    equity, peak, max_dd = 1.0, 1.0, 0.0
    weeks: list[dict] = []
    for q in quotes:
        qty = math.floor(equity / lot + 1e-9) * lot
        if qty <= 0:
            break
        if scenario == "mark":
            sold, price, fees = qty, q.mark, 0.0
        elif scenario == "mark+fee":
            sold, price = qty, q.mark
            fees = sold * fee(price)
        elif venue == "okx":  # bid+fee: walk the real book
            want = round(qty / lot)
            got, value = 0, 0.0
            for p, size in q.bids:
                take = min(want - got, int(size))
                got, value = got + take, value + take * p
                if got >= want:
                    break
            sold = got * lot
            price = value / got if got else 0.0
            fees = sold * fee(price) if got else 0.0
        else:  # Deribit bid+fee
            sold, price = qty, q.mark * (1 - (q.bid_discount or 0.0))
            fees = sold * fee(price)
        payout = sold * max(q.strike - q.settle, 0.0) / q.settle
        pnl = sold * price - fees - payout
        before = equity
        equity += pnl
        peak = max(peak, equity)
        max_dd = min(max_dd, equity / peak - 1)
        weeks.append(
            dict(
                friday=q.friday,
                ret=pnl / before,
                premium=sold * price / before,
                payout=payout / before,
                fees=fees / before,
                fill=sold / qty,
                itm=q.settle < q.strike,
                equity=equity,
            )
        )
    return summarize(weeks, quotes, max_dd)


def summarize(weeks: list[dict], quotes: list[Quote], max_dd: float) -> dict:
    if not weeks:
        return {}
    first, last = weeks[0]["friday"], weeks[-1]["friday"] + dt.timedelta(days=2)
    years = (last - first).days / 365.25
    rets = [w["ret"] for w in weeks]
    final = weeks[-1]["equity"]
    mean, sd = statistics.mean(rets), statistics.pstdev(rets)
    skew = sum((r - mean) ** 3 for r in rets) / len(rets) / sd**3 if sd else 0.0
    yearly: dict[int, float] = defaultdict(lambda: 1.0)
    for w in weeks:
        yearly[w["friday"].year] *= 1 + w["ret"]
    worst = min(weeks, key=lambda w: w["ret"])
    return dict(
        start=str(first),
        end=str(last),
        weeks=len(weeks),
        final=final,
        cagr=final ** (1 / years) - 1,
        simple=(final - 1) / years,
        max_dd=max_dd,
        win=sum(r > 0 for r in rets) / len(rets),
        itm=sum(w["itm"] for w in weeks) / len(weeks),
        worst=(str(worst["friday"]), worst["ret"]),
        sharpe=mean / sd * math.sqrt(52) if sd else 0.0,
        skew=skew,
        premium=sum(w["premium"] for w in weeks) / len(weeks),
        payout=sum(w["payout"] for w in weeks) / len(weeks),
        fees=sum(w["fees"] for w in weeks) / len(weeks),
        fill=statistics.mean(w["fill"] for w in weeks),
        partial=sum(w["fill"] < 0.999 for w in weeks),
        yearly={y: v - 1 for y, v in sorted(yearly.items())},
        avg_iv=statistics.mean(q.iv for q in quotes),
        avg_delta=statistics.mean(q.delta for q in quotes),
        avg_otm=statistics.mean(1 - q.strike / q.spot for q in quotes),
        curve=[(str(w["friday"]), round(w["equity"], 6)) for w in weeks],
    )


def window(quotes: list[Quote], start: dt.date, end: dt.date) -> list[Quote]:
    return [q for q in quotes if start <= q.friday <= end]


def table(rows: list[tuple[str, dict]]) -> str:
    head = (
        "| Run | Weeks | 1 BTC to | CAGR | Simple/yr | Max DD | Win | Worst week | "
        "Sharpe | Skew | Premium/wk | Payout/wk | Fees/wk | Filled |\n"
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n"
    )
    lines = []
    for name, r in rows:
        if not r:
            lines.append(f"| {name} | 0 | | | | | | | | | | | | |")
            continue
        lines.append(
            f"| {name} | {r['weeks']} | {r['final']:.3f} | {r['cagr']:.1%} | {r['simple']:.1%} "
            f"| {r['max_dd']:.1%} | {r['win']:.0%} | {r['worst'][1]:.1%} ({r['worst'][0]}) "
            f"| {r['sharpe']:.2f} | {r['skew']:.1f} | {r['premium']:.3%} | {r['payout']:.3%} "
            f"| {r['fees']:.3%} | {r['fill']:.0%} |"
        )
    return head + "\n".join(lines)


def main() -> None:
    d_quotes, d_info = deribit_quotes()
    o_quotes, o_info = okx_quotes()
    out = ["# WKPT backtest output", ""]
    out.append(
        f"Deribit data: {json.dumps({k: v for k, v in d_info.items() if k != 'skipped_dates'})}"
    )
    out.append(f"OKX data: {json.dumps({k: v for k, v in o_info.items() if k != 'skipped_dates'})}")
    out.append("")
    results: dict[str, dict] = {}
    rows = []
    for venue, quotes in (("deribit", d_quotes), ("okx", o_quotes)):
        for scenario in ("mark", "mark+fee", "bid+fee"):
            r = run(quotes, venue, scenario)
            results[f"{venue} {scenario}"] = r
            label = "mid" if venue == "okx" and scenario != "bid+fee" else scenario
            label = label.replace("mark", "mid") if venue == "okx" else label
            rows.append((f"{venue} {label}, full history", r))
    if d_quotes:
        start, end = d_quotes[0].friday, d_quotes[-1].friday
        for scenario in ("mark", "mark+fee", "bid+fee"):
            r = run(window(o_quotes, start, end), "okx", scenario)
            results[f"okx {scenario} deribit-window"] = r
            label = scenario.replace("mark", "mid")
            rows.append((f"okx {label}, {start} on", r))
    out.append(table(rows))
    out.append("")
    for name, r in results.items():
        if not r:
            continue
        years = ", ".join(f"{y}: {v:+.1%}" for y, v in r["yearly"].items())
        out.append(
            f"- {name}: {years}; avg IV {r['avg_iv']:.0%}, avg delta {r['avg_delta']:.2f}, "
            f"avg strike {r['avg_otm']:.1%} below spot, ITM {r['itm']:.0%}, partial fills "
            f"{r['partial']}"
        )
    text = "\n".join(out)
    print(text)
    if len(sys.argv) > 1:
        pathlib.Path(sys.argv[1]).write_text(text + "\n")
    (CACHE / "results.json").write_text(json.dumps(results, default=str))
    weeks = {
        "deribit": [q.__dict__ | {"friday": str(q.friday)} for q in d_quotes],
        "okx": [
            {k: v for k, v in q.__dict__.items() if k != "bids"} | {"friday": str(q.friday)}
            for q in o_quotes
        ],
        "info": {"deribit": d_info, "okx": o_info},
    }
    (CACHE / "quotes.json").write_text(json.dumps(weeks, default=str))


if __name__ == "__main__":
    main()
