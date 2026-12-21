"""P2 with scheme 6 as one account, marked every hour, paying OKX's spread and settlement fee.

The other scripts add up the legs' daily returns, mark some legs once a day and pay a
spread averaged from Deribit's trades. An independent review showed that this hides
losses inside the day and prices no one would get. Fixed before the first run of this one:

- One account. Every trade is sized from total equity; every position is marked hourly.
- The main cost is OKX's own half spread, from one look at its book on 2026-12-21 (options
  within 12% of spot): see OKX_COST. Lighter costs are printed beside it.
- 2 bp settlement fee, capped at 12.5% of the payoff (an assumption, not checked on OKX).
- The drawdown is also taken at each hour's high and low, volatility up 15%.
- 12-13 March 2020 is replayed from every sixth hour of the backtest, volatility doubled.

Result, full size: 30.8% a year with -20.1% drawdown at the chosen hours, 28.3% and -24.1%
at the median pair of hours, -29.9% inside the worst hour. Earlier scripts said 43% and
-16%. Rules, reasoning and what is still open: docs/strategies/p2-portfolio.md.

    uv run --with numpy python research/p2_account.py
"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import ma30_drawdown_check as check
import p1p2_replicate as engine
from ma30_drawdown_check import CUT, DAYS, FITTED
from ma_strike_backtest import bs
from p1p2_fetch_candles import CACHE, DAY, ms
from p1p2_live_swap import fills, friday_spread
from p1p2_replicate import HOUR, YEAR, Market, fee, payoff, trend

# Half spread by (under four days to expiry, price at least 0.005).
OKX_COST = {(True, False): 1e-4, (True, True): 6e-4, (False, False): 1e-4, (False, True): 5e-4}
FULL = (1.0, 1.0, 0.2)
PERIODS = (slice(None, CUT * 24), slice(CUT * 24 - 1, None), slice(None))


def okx(price: float, selling: bool, short_dated: bool) -> float:
    cost = OKX_COST[short_dated, price >= 0.005]
    return max(price - cost, 0.0) if selling else price + cost


def deribit(weekly, friday):
    week, two_day = fills(weekly, 1), fills(friday, 1)

    def fill(price: float, selling: bool, short_dated: bool) -> float:
        return (two_day if short_dated else week)["sell" if selling else "buy"](price)

    return fill


class Account:
    def __init__(self, m: Market, fill, settle_fee: float):
        self.m, self.fill, self.settle_fee = m, fill, settle_fee
        self.cash, self.held = 1.0, []

    def vol(self, p, at: int, spot: float) -> float:
        if p["expiry"] - at >= 2 * HOUR:
            if p["leg"] == "fly":
                key = (p["expiry"], at)
                if key not in SMILES:
                    SMILES[key] = self.m.smile(p["expiry"], at, spot)
                if len(SMILES[key][0]) >= 2:
                    p["vol"] = float(np.interp(p["strike"], *SMILES[key]))
            else:
                p["vol"] = self.m.vol(p["expiry"], at, p["strike"], p["put"]) or p["vol"]
        return p["vol"]

    def mark(self, p, at: int, spot: float) -> float:
        years = (p["expiry"] - at) / YEAR
        return bs(spot, p["strike"], years, self.vol(p, at, spot), p["put"]) / spot

    def equity(self, at: int, spot: float) -> float:
        return self.cash + sum(p["qty"] * self.mark(p, at, spot) for p in self.held)

    def open(self, leg, expiry, strike, put, price, at, *, qty=0.0, spend=0.0):
        got = self.fill(price, qty < 0, leg == "fly")
        qty = qty or spend / (got + fee(got))
        self.cash -= qty * got + abs(qty) * fee(got)
        self.held.append(dict(leg=leg, expiry=expiry, strike=strike, put=put, qty=qty,
                              opened=at, vol=0.6))  # fmt: skip

    def expire(self, at: int, spot: float):
        for p in [p for p in self.held if p["expiry"] <= at]:
            paid = payoff(p["strike"], p["put"], self.m.settle(p["expiry"], spot))
            self.cash += p["qty"] * paid - abs(p["qty"]) * min(self.settle_fee, 0.125 * paid)
            self.held.remove(p)


SMILES: dict = {}


def listed(m: Market, day, at: int):
    return [k for k, created in m.listed.get(day, []) if created <= at]


def run(
    m, signals, fill, settle_fee=0.0002, scale=FULL, hour=0, trend_hour=9, log=None, rule=FITTED
):
    """Hourly equity. `signals` maps a day to (put, (expiry, strike, price)) of the trend leg."""
    book, marks = Account(m, fill, settle_fee), []
    target, first, last = rule["tenor"]
    for day in DAYS:
        for h in range(24):
            at = ms(day, h)
            spot = m.spot[at]
            book.expire(at, spot)
            short = next((p for p in book.held if p["leg"] == "ma"), None)
            if short and short["opened"] < at <= short["expiry"] - 2 * HOUR:
                strike, put = short["strike"], short["put"]
                due = rule["hourly_stop"] or h == hour
                if due and (spot <= strike if put else spot >= strike):
                    price = m.price(short["expiry"], at, strike, put, spot)
                    paid = fill(payoff(strike, put, spot) if price is None else price, False, False)
                    book.cash += short["qty"] * paid - abs(short["qty"]) * fee(paid)
                    book.held.remove(short)
                    short = None
            if h == hour and not short and day < DAYS[-1] and scale[0]:
                average = sum(m.spot[ms(day - i * DAY, h)] for i in range(30)) / 30
                put = spot > average
                near = rule.get("near", 0) <= abs(spot / average - 1) <= rule.get("far", 9)
                tenors = sorted(range(first, last + 1), key=lambda a: (abs(a - target), a))
                for ahead in tenors if near else []:
                    strikes = listed(m, day + ahead * DAY, at)
                    if not rule["nearest"]:
                        strikes = [k for k in strikes if (k < spot if put else k > spot)]
                    if not strikes:
                        continue
                    strike = min(strikes, key=lambda k: abs(k - average))
                    expiry = ms(day + ahead * DAY, 8)
                    price = m.price(expiry, at, strike, put, spot)
                    if price is not None:
                        if price >= rule.get("least", 0):
                            qty = -scale[0] * book.equity(at, spot)
                            book.open("ma", expiry, strike, put, price, at, qty=qty)
                        break
            if h == 16 and day.weekday() == 4 and day <= DAYS[-3] and scale[1]:
                expiry, strikes = ms(day + 2 * DAY, 8), listed(m, day + 2 * DAY, at)
                smile, size = m.smile(expiry, at, spot), scale[1] * book.equity(at, spot)
                body = min(strikes, key=lambda k: abs(k - spot))
                above = min((k for k in strikes if k > body), key=lambda k: abs(k - body * 1.045))
                below = min((k for k in strikes if k < body), key=lambda k: abs(k - body * 0.955))
                for strike, put, side in (
                    (above, False, 1), (below, True, 1), (body, False, -1), (body, True, -1)
                ):  # fmt: skip
                    vol = float(np.interp(strike, *smile))
                    price = bs(spot, strike, (expiry - at) / YEAR, vol, put) / spot
                    book.open("fly", expiry, strike, put, price, at, qty=side * size)
            if h == trend_hour and day in signals and scale[2]:
                put, (expiry, strike, price) = signals[day]
                spend = scale[2] * 0.05 * book.equity(at, spot)
                book.open("trend", expiry, strike, put, price, at, spend=spend)
            marks.append(book.equity(at, spot))
            if log is not None:
                log.append((at, spot, book.cash, marks[-1], [dict(p) for p in book.held]))
    return np.array(marks)


def signals_at(m: Market, hour: int) -> dict:
    found, pick = {}, engine.pick_long

    def spy(market, day, now, spot, put):
        chosen = pick(market, day, now, spot, put)
        if chosen and day >= DAYS[0]:
            found[day] = (put, chosen)
        return chosen

    engine.pick_long = spy
    try:
        trend(m, DAYS, "EMA", hour)
    finally:
        engine.pick_long = pick
    return found


def result(value) -> list[float]:
    out = []
    for cut in PERIODS:
        v = value[cut] / value[cut][0]
        out += [
            (v[-1] ** (8766 / len(v)) - 1) * 100,
            (v / np.maximum.accumulate(v) - 1).min() * 100,
        ]
    return out


def show(name: str, r) -> None:
    print(f"{name:36}" + " | ".join(f"{r[i]:6.1f} /{r[i + 1]:6.1f}" for i in (0, 2, 4)), flush=True)


def inside_the_hour(log) -> tuple[float, str, float]:
    bars = {r[0]: (r[2], r[3]) for r in json.loads((CACHE / "hourly.json").read_text())}
    peak, worst = 1.0, (0.0, "", 0.0)
    for at, spot, cash, equity, held in log:
        peak = max(peak, equity)
        for price in bars.get(at, (spot, spot)):
            value = cash + sum(
                p["qty"] * bs(price, p["strike"], max(p["expiry"] - at - HOUR / 2, HOUR / 4) / YEAR,
                              p["vol"] * 1.15, p["put"]) / price for p in held)  # fmt: skip
            when = dt.datetime.fromtimestamp(at / 1000, dt.UTC).strftime("%Y-%m-%d %H:00")
            worst = min(worst, (value / peak - 1, when, value / equity - 1))
    return worst


def replay_crash(m: Market, log) -> np.ndarray:
    """Lowest equity over 48 hours of March 2020's path, as a share of the starting equity."""
    start = ms(dt.date(2020, 3, 12))
    path = [m.spot[start + i * HOUR] / m.spot[start] for i in range(49)]
    lows = []
    for at, spot, cash, equity, held in log[::6]:
        low, held = 0.0, list(held)
        for i, move in enumerate(path[1:], 1):
            now, price, value, kept = at + i * HOUR, spot * move, 0.0, []
            for p in held:
                strike, put = p["strike"], p["put"]
                if p["expiry"] <= now:
                    cash += p["qty"] * payoff(strike, put, price)
                    continue
                years = (p["expiry"] - now) / YEAR
                worth = bs(price, strike, years, min(p["vol"] * 2, 3.0), put) / price
                if p["leg"] == "ma" and (price <= strike if put else price >= strike):
                    cash += p["qty"] * okx(worth, False, False)
                    continue
                kept.append(p)
                value += p["qty"] * worth
            held = kept
            low = min(low, (cash + value) / equity - 1)
        lows.append(low * 100)
    return np.array(lows)


def job(name_and_args):
    name, kwargs, logged = name_and_args
    log = [] if logged else None
    fill = FILLS[kwargs.pop("fill", "okx")]
    hour = kwargs.get("trend_hour", 9)
    value = run(M, SIGNALS.get(hour) or signals_at(M, hour), fill, log=log, **kwargs)
    extra = (inside_the_hour(log), replay_crash(M, log)) if logged else None
    return name, result(value), extra, value if logged else None


def main() -> None:
    global M, SIGNALS, FILLS
    M = Market()
    SIGNALS = {9: signals_at(M, 9)}
    FILLS = {
        "none": lambda price, selling, short_dated: price,
        "deribit": deribit(check.measure(), friday_spread()),
        "okx": okx,
    }
    half = tuple(x / 2 for x in FULL)
    jobs = [
        ("no spread, no settlement fee", dict(fill="none", settle_fee=0.0), False),
        ("Deribit's average spread", dict(fill="deribit"), False),
        ("MAIN: OKX's spread, full size", {}, True),
        ("MAIN, half size", dict(scale=half), True),
        ("MA30 leg alone", dict(scale=(1, 0, 0)), False),
        ("butterfly alone", dict(scale=(0, 1, 0)), False),
        ("without the trend leg (P1)", dict(scale=(1, 1, 0)), False),
    ]
    # Each MA30 hour is paired with a different trend hour, so neither is the chosen one.
    hours = [(h, dict(hour=h, trend_hour=(h * 7 + 9) % 24), False) for h in range(24)]
    with Pool(4) as pool:
        named = pool.map_async(job, jobs, chunksize=1)
        spread_out = pool.map_async(job, hours, chunksize=1)
        named = named.get()
        print(f"\na year % / max drawdown %\n{'':36}2020-02..2022 | 2023..2026-12 | whole")
        for name, r, extra, value in named:
            show(name, r)
            if extra:
                (deep, when, drop), lows = extra
                print(
                    f"    deepest in an hour {100 * deep:.1f}% at {when}, {100 * drop:.1f}% in it"
                )
                print(f"    March 2020 replayed: median low {np.median(lows):.0f}%,", end="")
                print(f" worst 5% {np.percentile(lows, 5):.0f}%, worst {lows.min():.0f}%")
                last = {d.year: i * 24 + 23 for i, d in enumerate(DAYS)}
                ends = np.array([1.0, *(value[i] for i in last.values())])
                gains = zip(last, 100 * (ends[1:] / ends[:-1] - 1), strict=True)
                print("    by year: " + " ".join(f"{y}:{g:+.0f}%" for y, g in gains))
        table = np.array([r for _, r, _, _ in spread_out.get()])
    show("24 pairs of hours, median", np.median(table, 0))
    show("24 pairs of hours, worst of each", table.min(0))
    show("24 pairs of hours, best of each", table.max(0))


if __name__ == "__main__":
    main()
