"""Independent replication of the P1 and P2 portfolio charts on real Deribit trades.

The charts (from an outside author, rules not published) combine, by adding weighted
daily returns and compounding:

    P1 = 1.0 x "MA30 scheme 6" + 1.0 x weekend iron butterfly opened Friday 16:00 UTC
    P2 = P1 + 0.2 x "SMA6/60, IV percentile < 38%" (the trend option buyer)

Deribit's public history serves option trades only from 2024-11-21, so this runs
2024-11-21 to 2026-12-20 only. Every rule below is an assumption, chosen as the plain
reading of the chart's labels; the variants show how much each assumption moves the
result. Pricing: each contract at the median implied volatility of its own trades in
the hour, else at the volatility of the nearest strike that traded (the same method as
`service_rule_backtest.py`). Fees: Deribit's, 3 bp of the underlying a leg capped at
12.5% of the option's price; no delivery fee on daily options; 1.5 bp, same cap, on
others that settle in the money. Settlement on Deribit's 08:00 delivery price.

    uv run python research/p1p2_fetch.py 2020-02-07 2026-12-18
    uv run python research/fetch_deribit_trades.py 2024-11-21 2026-12-20
    uv run python research/p1p2_replicate.py
"""

from __future__ import annotations

import datetime as dt
import json
import math
import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import itertools

import service_rule_backtest as rule
from ma_strike_backtest import bs
from ma_strike_real_iv import implied_vol
from service_rule_backtest import hourly_spot, load_day, params, with_real_listing
from trend_long_options import delta, ema

HERE = pathlib.Path(__file__).parent
CACHE = HERE / ".cache"
START, END = dt.date(2024, 11, 21), dt.date(2026, 12, 20)
SEED = dt.date(2023, 12, 1)  # spot history before START: the averages need it
DAY = dt.timedelta(days=1)
FEE, FEE_CAP, DELIVERY_FEE = 0.0003, 0.125, 0.00015
ENTRY = dt.time(16)
EXPIRY = dt.time(8)

# What the charts show over their whole window, 2020-02-06 to 2026-12-20, and what can
# be read off them for 2024-11-21 onward (by eye, about +-0.1 on each level).
CHART = {
    "MA30": dict(cagr=15.57, mdd=-8.67, start=2.30, end=2.702),
    "fly": dict(cagr=21.84, mdd=-13.25, start=2.60, end=3.884),
    "trend": dict(cagr=32.96, mdd=-28.96, start=2.25, end=7.079),
    "P1": dict(cagr=40.74, mdd=-15.68, start=7.0, end=10.462),
    "P2": dict(cagr=49.58, mdd=-15.68, start=8.4, end=15.898),
}


def fee(price: float) -> float:
    return min(FEE, FEE_CAP * price)


# ---------------------------------------------------------------- data


def daily_data():
    """09:00 days from SEED: real trades from START, spot only before (perpetual's 09:00 open)."""
    rule.GRID_DAYS = 28
    hourly = hourly_spot(SEED, END)
    data = {}
    day = SEED
    while day <= END:
        loaded = load_day(day) if day >= START else None
        if loaded:
            data[day] = loaded
        elif day < START and hourly.get(day):
            data[day] = (hourly[day][0][0], {}, [], {})
        elif day - DAY in data:
            data[day] = data[day - DAY]
        day += DAY
    return with_real_listing(data), hourly


def delivery() -> dict[dt.date, float]:
    raw = json.loads((CACHE / "delivery_btc.json").read_text())
    return {dt.date.fromisoformat(d): p for d, p in raw.items()}


def dvol_at_nine() -> dict[dt.date, float]:
    out = {}
    for ts, close in json.loads((CACHE / "dvol_btc.json").read_text()).items():
        when = dt.datetime.fromtimestamp(int(ts) / 1000, dt.UTC)
        if when.hour == 9:
            out[when.date()] = close
    return out


def listing() -> dict[dt.date, list[tuple[float, bool, int]]]:
    out: dict[dt.date, list[tuple[float, bool, int]]] = {}
    for name, created, _expires in json.loads((CACHE / "instruments.json").read_text()):
        _, code, strike, kind = name.split("-")
        expiry = dt.datetime.strptime(code, "%d%b%y").date()
        out.setdefault(expiry, []).append((float(strike), kind == "P", created))
    return out


# ---------------------------------------------------------------- MA30 leg


def ma30(data, hourly, lo=8, hi=21, target=14, **kwargs):
    """The service's own rule (`arb.core.decision.decide`); daily marks from START."""
    trace: list = []
    result = rule.run(data, START, END, params(lo, hi, target), hourly, trace=trace, **kwargs)
    return {day: mark for day, _spot, mark, _held in trace}, result


# ---------------------------------------------------------------- trend leg


def trend(data, dvol, settle, budget=0.05, fast=6, slow=60, rank_below=0.38, tenor=14):
    """Buy the ~14-day option nearest 0.40 delta when the fast EMA crosses the slow one
    and DVOL at 09:00 ranks under `rank_below` of its last 365 days; hold to expiry."""
    days = sorted(data)
    spot = [data[d][0] for d in days]
    quick, slack = ema(spot, fast), ema(spot, slow)
    equity, held, marks, trades = 1.0, [], {}, []
    for i, day in enumerate(days):
        if day < START:
            continue
        s, surface, _quotes, listed = data[day]
        for p in [p for p in held if p["expiry"] <= day]:
            held.remove(p)
            px = settle.get(p["expiry"], s)
            payoff = max(p["strike"] - px, 0) if p["put"] else max(px - p["strike"], 0)
            payoff /= px
            # Weekly and monthly options pay a delivery fee when they settle in the money.
            equity += p["qty"] * (payoff - (min(DELIVERY_FEE, FEE_CAP * payoff) if payoff else 0))
            trades.append((p["day"], p["put"], p["paid"], p["qty"] * payoff))
        crossed = (quick[i - 1] > slack[i - 1]) != (quick[i] > slack[i])
        past = [dvol[d] for d in days[i - 365 : i] if d in dvol]
        if crossed and day in dvol and len(past) > 300 and day < END:
            rank = sum(v < dvol[day] for v in past) / len(past)
            put = quick[i] < slack[i]
            pick = choose(day, s, listed, put, tenor, 0.40) if rank < rank_below else None
            if pick:
                expiry, strike, iv = pick
                price = bs(s, strike, (expiry - day).days / 365, iv, put) / s
                paid = budget * equity
                equity -= paid
                held.append(dict(day=day, put=put, strike=strike, expiry=expiry, paid=paid,
                                 qty=paid / (price + fee(price))))  # fmt: skip
        worth = 0.0
        for p in held:
            left = (p["expiry"] - day).days
            iv = implied_vol(surface, left, p["strike"], p["put"]) or 0.5
            worth += p["qty"] * bs(s, p["strike"], left / 365, iv, p["put"]) / s
        marks[day] = equity + worth
    return marks, trades


def choose(day, spot, listed, put, tenor, target):
    expiries = {e for (e, _k, p) in listed if p == put and 8 <= (e - day).days <= 21}
    if not expiries:
        return None
    expiry = min(expiries, key=lambda e: (abs((e - day).days - tenor), e))
    years = (expiry - day).days / 365
    best = min(
        (
            (abs(abs(delta(spot, k, years, ivs[0], p)) - target), k, ivs[0])
            for (e, k, p), ivs in listed.items()
            if e == expiry and p == put
        ),
        default=None,
    )
    return (expiry, best[1], best[2]) if best else None


# ---------------------------------------------------------------- weekend butterfly


def friday(day: dt.date):
    """Spot, per-contract volatilities and a surface from the 16:00 hour's trades, and the
    taker's median discount (sell) and markup (buy) against mark on options under 4 days."""
    path = CACHE / "fri16" / f"{day}.json"
    rows = json.loads(path.read_text()) if path.exists() else []
    if not rows:
        return None
    spot = statistics.median(r[3] for r in rows[:25])
    traded: dict[tuple[dt.date, float, bool], list[float]] = {}
    surface: dict[int, list[tuple[float, bool, float]]] = {}
    sells, buys = [], []
    for name, price, iv, _index, _ts, side, mark, _amount in rows:
        _, code, strike, kind = name.split("-")
        expiry = dt.datetime.strptime(code, "%d%b%y").date()
        if expiry <= day or not iv:
            continue
        key = (expiry, float(strike), kind == "P")
        traded.setdefault(key, []).append(iv / 100)
        surface.setdefault((expiry - day).days, []).append((key[1], key[2], iv / 100))
        if mark and (expiry - day).days <= 3:
            (sells if side == "sell" else buys).append(price / mark - 1)
    crossing = (
        statistics.median(sells) if len(sells) >= 5 else 0.0,
        statistics.median(buys) if len(buys) >= 5 else 0.0,
    )
    return spot, traded, surface, crossing


def fly(data, settle, listed, wing=0.05, expiry_days=2, leverage=1.0, taker=False, body=0.0):
    """Every Friday 16:00 UTC: sell the call and the put at the listed strike nearest spot
    (`body` > 0 sells strikes that far either side instead: an iron condor), buy the call
    and the put nearest `wing` beyond spot, all expiring `expiry_days` later at 08:00.
    Notional per leg = equity x leverage. Held to settlement; marked each day at 09:00."""
    equity, marks, rounds, legs = 1.0, {}, [], None
    for day in sorted(d for d in data if d >= START):
        if legs and legs["expiry"] <= day:
            px = settle[legs["expiry"]]
            pay = 0.0
            for strike, put, sign, _iv in legs["legs"]:
                pay += sign * (max(strike - px, 0) if put else max(px - strike, 0)) / px
            equity -= legs["qty"] * pay
            rounds.append((legs["day"], legs["credit"], legs["qty"] * pay))
            legs = None
        if legs:
            s, surface = data[day][0], data[day][1]
            hours = (dt.datetime.combine(legs["expiry"], EXPIRY)
                     - dt.datetime.combine(day, dt.time(9))).total_seconds() / 3600  # fmt: skip
            worth = sum(
                sign
                * bs(
                    s,
                    k,
                    hours / 8760,
                    implied_vol(surface, (legs["expiry"] - day).days, k, put) or iv,
                    put,
                )
                / s
                for k, put, sign, iv in legs["legs"]
            )
            marks[day] = equity - legs["qty"] * worth
        else:
            marks[day] = equity
        if day.weekday() == 4 and not legs and day < END and (fri := friday(day)):
            legs = open_fly(day, fri, listed, wing, expiry_days, body)
            if legs:
                legs["qty"] = equity * leverage
                sell, buy = fri[3] if taker else (0.0, 0.0)
                credit = cost = 0.0
                for k, put, sign, iv in legs["legs"]:
                    price = bs(fri[0], k, legs["hours"] / 8760, iv, put) / fri[0]
                    paid_fee = fee(price)
                    if sign > 0:  # sold
                        credit += price * (1 + sell) - paid_fee
                    else:
                        cost += price * (1 + buy) + paid_fee
                legs["credit"] = legs["qty"] * (credit - cost)
                equity += legs["credit"]
    return marks, rounds


def open_fly(day, fri, listed, wing, expiry_days, body):
    spot, traded, surface, _crossing = fri
    expiry = day + dt.timedelta(days=expiry_days)
    entry = dt.datetime.combine(day, ENTRY, dt.UTC)
    strikes = sorted({k for k, _p, created in listed.get(expiry, [])
                      if created <= entry.timestamp() * 1000})  # fmt: skip
    if len(strikes) < 3:
        return None

    def near(x):
        return min(strikes, key=lambda k: abs(k - x))

    def vol(k, put):
        ivs = traded.get((expiry, k, put))
        return statistics.median(ivs) if ivs else implied_vol(surface, expiry_days, k, put)

    short_c, short_p = near(spot * (1 + body)), near(spot * (1 - body))
    long_c, long_p = near(spot * (1 + wing)), near(spot * (1 - wing))
    if not (long_p < short_p <= short_c < long_c):
        return None
    legs = [(short_c, False, 1), (short_p, True, 1), (long_c, False, -1), (long_p, True, -1)]
    with_vol = [(k, put, sign, vol(k, put)) for k, put, sign in legs]
    if any(v is None for *_x, v in with_vol):
        return None
    hours = (dt.datetime.combine(expiry, EXPIRY, dt.UTC) - entry).total_seconds() / 3600
    return dict(day=day, expiry=expiry, hours=hours, legs=with_vol)


# ---------------------------------------------------------------- results


def stats(marks: dict[dt.date, float]) -> dict:
    days = sorted(marks)
    values = [marks[d] / marks[days[0]] for d in days]
    returns = [b / a - 1 for a, b in itertools.pairwise(values)]
    peak, mdd = 0.0, 0.0
    for v in values:
        peak = max(peak, v)
        mdd = min(mdd, v / peak - 1)
    weekly = [b / a - 1 for a, b in zip(values[::7], values[7::7], strict=False)]
    years = (days[-1] - days[0]).days / 365

    def sharpe(r, n):
        sd = statistics.stdev(r)
        return statistics.mean(r) / sd * math.sqrt(n) if sd else 0.0

    return dict(
        growth=round(values[-1], 3),
        cagr=round((values[-1] ** (1 / years) - 1) * 100, 2),
        mdd=round(mdd * 100, 2),
        sharpe=f"{sharpe(returns, 365):.2f}/{sharpe(weekly, 52):.2f}",
    )


def combine(legs: list[tuple[float, dict[dt.date, float]]]) -> dict[dt.date, float]:
    """Weighted sum of the legs' daily returns, compounded, as the charts do."""
    days = sorted(set.intersection(*(set(m) for _w, m in legs)))
    out, value = {days[0]: 1.0}, 1.0
    for a, b in itertools.pairwise(days):
        value *= 1 + sum(w * (m[b] / m[a] - 1) for w, m in legs)
        out[b] = value
    return out


def chart_line(name: str) -> str:
    c = CHART[name]
    return (
        f"{'chart, whole 2020-02..2026-12':38} cagr {c['cagr']:6.2f} mdd {c['mdd']:7.2f}   "
        f"| chart, same stretch by eye: x{c['end'] / c['start']:.2f}"
    )


def show(name: str, marks) -> None:
    s = stats(marks)
    print(f"{name:38} cagr {s['cagr']:6.2f} mdd {s['mdd']:7.2f}   | growth x{s['growth']:.2f}"
          f"  sharpe d/w {s['sharpe']}")  # fmt: skip


def yearly(name: str, marks) -> None:
    cells = []
    for year in (2025, 2026):
        part = {d: v for d, v in marks.items() if d.year == year}
        s = stats(part)
        cells.append(f"{year} {(s['growth'] - 1) * 100:+6.1f}% mdd {s['mdd']:6.1f}%")
    print(f"{'':4}{name:34}" + "   ".join(cells))


def main() -> None:
    data, hourly = daily_data()
    settle, listed, dvol = delivery(), listing(), dvol_at_nine()
    print(f"# P1/P2 on real Deribit trades, {START} to {END}\n")

    print("## MA30 leg (the live rule's family), 1x")
    print(chart_line("MA30"))
    variants = {
        "14d daily (the live rule)": {},
        "7d daily": dict(lo=4, hi=14, target=7),
        "21d daily": dict(lo=14, hi=28, target=21),
        "14d + 21:00 check, reopen at once": dict(hourly_check="reopen_now", check_hours={12}),
        "14d + 21:00 check, reopen next 09:00": dict(hourly_check="reopen_next", check_hours={12}),
        "14d, bought wing 10%": dict(wing=0.10),
    }
    ma_runs = {}
    for name, kw in variants.items():
        ma_runs[name], result = ma30(data, hourly, **kw)
        show(name, ma_runs[name])
        print(f"{'':40}opened {result['opened']} breach closes {result['breach']}")

    print("\n## Weekend butterfly, Friday 16:00 UTC, notional 1x equity a leg")
    print(chart_line("fly"))
    fly_runs = {}
    for days, label in ((1, "Sat"), (2, "Sun"), (3, "Mon")):
        for wing in (0.03, 0.05, 0.08, 0.12):
            name = f"expiry {label} 08:00, wings {wing:.0%}"
            fly_runs[name], rounds = fly(data, settle, listed, wing=wing, expiry_days=days)
            show(name, fly_runs[name])
    print(f"{'':40}rounds opened: {len(rounds)} (last variant)")
    for name in ("expiry Sun 08:00, wings 5%", "expiry Mon 08:00, wings 5%"):
        days = 2 if "Sun" in name else 3
        marks, _ = fly(data, settle, listed, wing=0.05, expiry_days=days, taker=True)
        show(name + ", taker", marks)
        marks, _ = fly(data, settle, listed, wing=0.08, expiry_days=days, body=0.02)
        show(name.replace("wings 5%", "condor 2%/8%"), marks)

    print("\n## Trend leg (SMA6/60 on the chart; EMA in the repo's rule), 5% of equity a trade")
    print(chart_line("trend"))
    trend_runs = {}
    for kind, (fast, slow) in (("EMA", (6, 60)),):
        trend_runs[kind], trades = trend(data, dvol, settle, fast=fast, slow=slow)
        show(f"{kind} 6/60, DVOL rank < 38%", trend_runs[kind])
        for day, put, paid, got in trades:
            print(f"{'':6}{day} {'put ' if put else 'call'} paid {paid:.4f} got {got:.4f}"
                  f" ({got / paid - 1:+.1f}x)")  # fmt: skip

    print("\n## Portfolios (weighted daily returns, compounded)")
    base_ma = ma_runs["14d daily (the live rule)"]
    pairs = [(n, fly_runs[n]) for n in ("expiry Sun 08:00, wings 5%", "expiry Mon 08:00, wings 5%")]
    print("P1 " + chart_line("P1"))
    for name, f in pairs:
        show(
            f"P1 = MA30 14d + fly ({name.split(',')[0][7:10]} 5%)", combine([(1, base_ma), (1, f)])
        )
    print("P2 " + chart_line("P2"))
    for name, f in pairs:
        show(
            f"P2 = P1 + 0.2 trend ({name.split(',')[0][7:10]} 5%)",
            combine([(1, base_ma), (1, f), (0.2, trend_runs["EMA"])]),
        )

    print("\n## By year (each year from its first day)")
    yearly("MA30 14d", base_ma)
    for name, f in pairs:
        yearly(f"fly {name.split(',')[0][7:10]} 5%", f)
    yearly("trend", trend_runs["EMA"])

    for name, f in pairs:
        yearly(f"P1 ({name.split(',')[0][7:10]})", combine([(1, base_ma), (1, f)]))
        yearly(f"P2 ({name.split(',')[0][7:10]})",
               combine([(1, base_ma), (1, f), (0.2, trend_runs["EMA"])]))  # fmt: skip
    print("\n## Monthly, 2026-08 to 2026-12 (the charts fall at the end)")
    p1 = combine([(1, base_ma), (1, pairs[0][1])])
    for name, m in (("MA30 14d", base_ma), ("fly Sun 5%", pairs[0][1]), ("P1 (Sun)", p1)):
        cells = []
        for month in range(8, 13):
            part = sorted(d for d in m if d.year == 2026 and d.month == month)
            prev = max(d for d in m if d < part[0])
            cells.append(f"{month:02}: {(m[part[-1]] / m[prev] - 1) * 100:+5.1f}%")
        print(f"    {name:34}" + "  ".join(cells))


if __name__ == "__main__":
    main()
