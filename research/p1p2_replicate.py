"""Replication of the P1 and P2 portfolio charts on real Deribit prices, 2020-02 to 2026-12.

The charts come from an outside author who did not publish the rules:

    P1 = 1.0 x "MA30 scheme 6" + 1.0 x weekend iron butterfly opened Friday 16:00 UTC
    P2 = P1 + 0.2 x "SMA6/60, IV percentile < 38%"

The settings below were FITTED to the charts: their curves were read off the image and
about 19,000 rule variants compared with them. So a match here is not evidence that a
rule will earn anything. What the fit found:

- Butterfly: identified. Sunday 08:00 expiry, at-the-money body, wings 4.5% away. Four-week
  changes correlate 0.87 with the chart's.
- MA30: only the family. Seven-day options, a stop checked every hour, no trade close to
  the average or for a tiny premium. The totals match, but 21-day changes correlate about
  0.45 with the chart's, where reading error alone would still allow about 0.92.
- Trend leg: the repository's own rule; its result moves a lot with the hour of the check.

Prices are hourly candles turned into volatilities. Fees are 3 bp a leg capped at 12.5% of
the option's price. The spread and order size are not modelled.

    uv run python research/fetch_deribit_trades.py 2026-12-20 2026-12-20   # instrument list
    uv run python research/p1p2_fetch.py 2026-12-18 2026-12-18
    uv run python research/p1p2_fetch_candles.py fly   # then ma, then trend
    uv run --with numpy python research/p1p2_replicate.py
"""

from __future__ import annotations

import datetime as dt
import json
import math
import pathlib
import sqlite3
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import bs
from p1p2_fetch_candles import CACHE, DAY, DB, LAST, early_spots, listing, ms, sma
from trend_long_options import delta, ema

START = dt.date(2020, 2, 6)
HOUR, YEAR = 3_600_000, 3.15576e10
FEE, FEE_CAP = 0.0003, 0.125
CHART = {
    "MA30": "2.702  15.57   -8.67  1.66/1.67",
    "fly": "3.884  21.84  -13.25  2.13/2.23",
    "trend": "7.079  32.96  -28.96  1.34/1.15",
    "P1": "10.462  40.74  -15.68  2.63/2.55",
    "P2": "15.898  49.58  -15.68  2.91/2.85",
}


def fee(price: float) -> float:
    return min(FEE, FEE_CAP * price)


def payoff(strike: float, put: bool, price: float) -> float:
    return max(strike - price if put else price - strike, 0) / price


def cdf(x):
    """Normal distribution on arrays (Abramowitz and Stegun 26.2.17)."""
    t = 1 / (1 + 0.2316419 * np.abs(x))
    poly = 1.781477937 + t * (-1.821255978 + t * 1.330274429)
    poly = t * (0.31938153 + t * (-0.356563782 + t * poly))
    tail = np.exp(-x * x / 2) / 2.5066282746 * poly
    return np.where(x >= 0, 1 - tail, tail)


def prices(spot, strike, years, vol, put):
    sd = vol * np.sqrt(years)
    d1 = np.log(spot / strike) / sd + sd / 2
    call = cdf(d1) - strike / spot * cdf(d1 - sd)
    return np.where(put, call - 1 + strike / spot, call)


class Market:
    """Volatility by expiry, time and strike from every traded hour's open and close."""

    def __init__(self):
        self.spot, self.listed = early_spots(), {}
        for expiry, rows in listing().items():
            first: dict[float, int] = {}
            for strike, _name, created in rows:
                first[strike] = min(created, first.get(strike, created))
            self.listed[expiry] = sorted(first.items())
        raw = json.loads((CACHE / "delivery_btc.json").read_text())
        self.delivery = {dt.date.fromisoformat(d): p for d, p in raw.items()}
        self.cache: dict[tuple, float | None] = {}
        expires = {n: e for n, _, e in json.loads((CACHE / "instruments.json").read_text())}
        rows = []
        for name, bars in sqlite3.connect(DB).execute("select name, bars from candles"):
            expiry, strike, put = expires[name], float(name.split("-")[2]), name.endswith("P")
            for ts, opened, closed, _volume in json.loads(bars):
                for price, at in ((opened, ts), (closed, ts + HOUR)):
                    if (s := self.spot.get(at)) and expiry - at > 1.5 * HOUR:
                        rows.append((expiry, at, strike, put, price, s))
        expiry, at, strike, put, price, s = np.array(rows, float).T
        put, years = put > 0, (expiry - at) / YEAR
        low, high = np.full(len(s), 0.05), np.full(len(s), 5.0)
        ok = (price >= 0.0003) & (price > prices(s, strike, years, low, put) + 1e-5)
        ok &= price < prices(s, strike, years, high, put)
        for _ in range(30):
            mid = (low + high) / 2
            under = prices(s, strike, years, mid, put) < price
            low, high = np.where(under, mid, low), np.where(under, high, mid)
        table = np.c_[expiry, at, np.log(strike), put, low][ok]
        table = table[np.lexsort((table[:, 1], table[:, 0]))]
        starts = np.unique(table[:, 0], return_index=True)[1]
        self.table = {int(part[0, 0]): part for part in np.split(table, starts[1:])}

    def vol(self, expiry: int, at: int, strike: float, put: bool) -> float | None:
        key = (expiry, at, strike, put)
        if key not in self.cache:
            self.cache[key] = self._vol(*key)
        return self.cache[key]

    def _vol(self, expiry, at, strike, put):
        table = self.table.get(expiry)
        if table is None:
            return None
        # The nearest trades in strike and time win; the window widens only when empty.
        for hours in (2, 6, 18, 48):
            i, j = np.searchsorted(table[:, 1], (at - hours * HOUR, at + 2 * HOUR + 1))
            near = table[i:j]
            if len(near) < 2:
                continue
            gap = np.abs(near[:, 2] - math.log(strike))
            if gap.min() < 0.06:
                age = np.abs(near[:, 1] - at) / HOUR / 3
                weight = np.exp(-gap / 0.015 - age - (near[:, 3] != put) * 2)
                return float(weight @ near[:, 4] / weight.sum())
        return None

    def smile(self, expiry: int, at: int, spot: float):
        """(strikes, volatilities) from out-of-the-money trades around `at`. A two-day
        smile is too steep for `vol`, whose average over near strikes underprices wings."""
        table = self.table[expiry]
        i, j = np.searchsorted(table[:, 1], (at - 3 * HOUR, at + 3 * HOUR + 1))
        points: dict[float, list[tuple[float, float]]] = {}
        for _expiry, when, log_strike, put, vol in table[i:j]:
            strike, then = round(math.exp(log_strike), 4), self.spot.get(int(when), spot)
            if strike <= then * 1.002 if put else strike >= then * 0.998:
                points.setdefault(strike, []).append((1 / (1 + abs(when - at) / HOUR), vol))
        strikes = sorted(points)
        return strikes, [
            sum(w * v for w, v in points[k]) / sum(w for w, _ in points[k]) for k in strikes
        ]

    def price(self, expiry: int, at: int, strike: float, put: bool, spot: float) -> float | None:
        vol = self.vol(expiry, at, strike, put)
        return bs(spot, strike, (expiry - at) / YEAR, vol, put) / spot if vol else None

    def settle(self, expiry: int, fallback: float) -> float:
        return self.delivery.get(dt.datetime.fromtimestamp(expiry / 1000, dt.UTC).date(), fallback)


def ma30(
    m: Market,
    days,
    tenor,
    hour,
    average_hour,
    hourly_stop,
    nearest,
    near=0.0,
    far=9.0,
    least=0.0,
    sell=lambda price: price,
    buy=lambda price: price,
    stop_delay=0,
    stops=None,
):
    """Sell the option struck at the 30-day average; buy it back when spot reaches the strike.

    No new trade when spot is closer to the average than `near` or further than `far`, or
    for a premium under `least`. `nearest` lets the strike be slightly in the money. `sell`
    and `buy` turn a mid price into a fill; `stop_delay` fills a stop that many hours late;
    `stops` collects (time, strike, put, expiry) of every stop."""
    target, first, last = tenor
    equity, held, marks = 1.0, None, []
    for day in days:
        now = ms(day, hour)
        spot = m.spot[now]
        average = sum(m.spot[ms(day - i * DAY, average_hour)] for i in range(30)) / 30
        if held:
            expiry, strike, put, qty, credit, opened = held

            def crossed(price, strike=strike, put=put):
                return price <= strike if put else price >= strike

            checks = range(
                max(now - 24 * HOUR, opened) + HOUR, min(now, expiry - 2 * HOUR) + 1, HOUR
            )
            for at in checks if hourly_stop else [now] if expiry > now else []:
                price = m.spot.get(at, spot)
                if crossed(price):
                    if stops is not None:
                        stops.append((at, strike, put, expiry))
                    done = min(at + stop_delay * HOUR, expiry - 2 * HOUR)
                    price = m.spot.get(done, price)
                    cost = m.price(expiry, done, strike, put, price)
                    cost = buy(payoff(strike, put, price) if cost is None else cost)
                    equity += credit - qty * (cost + fee(cost))
                    held = None
                    break
            if held and expiry <= now:
                equity += credit - qty * payoff(strike, put, m.settle(expiry, spot))
                held = None
        if not held and near <= abs(spot / average - 1) <= far and day < days[-1]:
            put = spot > average
            for ahead in sorted(range(first, last + 1), key=lambda a: (abs(a - target), a)):
                expiry = ms(day + ahead * DAY, 8)
                strikes = [
                    k
                    for k, created in m.listed.get(day + ahead * DAY, [])
                    if created <= now and (nearest or (k < spot if put else k > spot))
                ]
                if not strikes:
                    continue
                strike = min(strikes, key=lambda k: abs(k - average))
                price = m.price(expiry, now, strike, put, spot)
                if price is not None:
                    if price >= least:
                        got = sell(price)
                        held = (expiry, strike, put, equity, equity * (got - fee(got)), now)
                    break
        value = equity
        if held:
            value += held[4] - held[3] * (m.price(held[0], now, held[1], held[2], spot) or 0)
        marks.append(value)
    return np.diff(np.r_[1.0, marks]) / np.r_[1.0, marks][:-1]


def fly(m: Market, days, wing: float, sell=lambda price: price, buy=lambda price: price):
    """Friday 16:00 UTC: sell the at-the-money call and put, buy both wings, to Sunday 08:00.
    Notional is the equity on each leg; the result is booked on Sunday."""
    out = np.zeros(len(days))
    for i, day in enumerate(days[:-2]):
        if day.weekday() != 4:
            continue
        now, expiry = ms(day, 16), ms(day + 2 * DAY, 8)
        spot, settled = m.spot[now], m.settle(expiry, 0.0)
        strikes = [k for k, created in m.listed.get(day + 2 * DAY, []) if created <= now]
        if len(strikes) < 4 or not settled:
            continue
        smile = m.smile(expiry, now, spot)
        if len(smile[0]) < 2:
            raise RuntimeError(f"no smile for {day}")
        body = min(strikes, key=lambda k: abs(k - spot))
        above = min((k for k in strikes if k > body), key=lambda k: abs(k - body * (1 + wing)))
        below = min((k for k in strikes if k < body), key=lambda k: abs(k - body * (1 - wing)))
        for strike, put, sold in ((body, 0, 1), (body, 1, 1), (above, 0, -1), (below, 1, -1)):
            vol = float(np.interp(strike, *smile))
            price = bs(spot, strike, (expiry - now) / YEAR, vol, bool(put)) / spot
            filled = sell(price) if sold > 0 else buy(price)
            out[i + 2] += sold * (filled - payoff(strike, bool(put), settled)) - fee(filled)
    return out


def trend(
    m: Market, days, kind: str, hour: int, budget=0.05, rank_below=0.38, buy=lambda price: price
):
    """Buy the ~14-day 0.40-delta option on a 6/60 cross while volatility ranks low."""
    dvol = {int(k): v for k, v in json.loads((CACHE / "dvol_btc.json").read_text()).items()}
    first = dt.date(2018, 10, 2)
    every = [first + i * DAY for i in range((LAST - first).days + 1)]
    spots = [m.spot[ms(d, hour)] for d in every]
    average = ema if kind == "EMA" else sma
    quick, slow = average(spots, 6), average(spots, 60)
    vols: list[float | None] = []
    for day, spot in zip(every, spots, strict=True):
        now = ms(day, hour)
        vol = dvol.get(now)
        if vol is None and dt.date(2019, 1, 15) <= day < dt.date(2021, 4, 1):
            # Before DVOL: the at-the-money volatility nearest 30 days out.
            near = [e for e in m.listed if 15 <= (e - day).days <= 60]
            for e in sorted(near, key=lambda e: abs((e - day).days - 30))[:2]:
                known = [k for k, created in m.listed[e] if created <= now]
                if known and vol is None:
                    strike = min(known, key=lambda k: abs(k - spot))
                    seen = m.vol(ms(e, 8), now, strike, strike < spot)
                    vol = seen * 100 if seen else None
        vols.append(vol if vol is not None else (vols[-1] if vols else None))
    equity, held, marks = 1.0, [], []
    for i, day in enumerate(every):
        if day < days[0]:
            continue
        now, spot = ms(day, hour), spots[i]
        for p in [p for p in held if p[0] <= now]:
            equity += p[3] * payoff(p[1], p[2], m.settle(p[0], spot))
            held.remove(p)
        put, level = quick[i] < slow[i], vols[i]
        if put != (quick[i - 1] < slow[i - 1]) and level:
            past = [v for v in vols[i - 365 : i] if v]
            if sum(v < level for v in past) / len(past) < rank_below:
                chosen = pick_long(m, day, now, spot, put)
                if chosen:
                    expiry, strike, price = chosen
                    price = buy(price)
                    held.append((expiry, strike, put, budget * equity / (price + fee(price))))
                    equity -= budget * equity
        marks.append(equity + sum(p[3] * (m.price(*p[:1], now, *p[1:3], spot) or 0) for p in held))
    return np.diff(np.r_[1.0, marks]) / np.r_[1.0, marks][:-1]


def pick_long(m: Market, day, now, spot, put):
    for ahead in sorted(range(8, 22), key=lambda a: (abs(a - 14), a)):
        expiry, best = ms(day + ahead * DAY, 8), None
        for strike, created in m.listed.get(day + ahead * DAY, []):
            if created > now or abs(strike / spot - 1) >= 0.2:
                continue
            vol = m.vol(expiry, now, strike, put)
            if vol:
                years = (expiry - now) / YEAR
                gap = abs(abs(delta(spot, strike, years, vol, put)) - 0.40)
                if best is None or gap < best[0]:
                    best = (gap, strike, bs(spot, strike, years, vol, put) / spot)
        if best:
            return expiry, best[1], best[2]
    return None


def show(name: str, returns, chart: str) -> None:
    value = np.cumprod(1 + returns)
    weekly = value[6::7][1:] / value[6::7][:-1] - 1
    drawdown = (value / np.maximum.accumulate(np.r_[1, value])[1:] - 1).min() * 100
    yearly = (value[-1] ** (365 / (len(value) - 1)) - 1) * 100
    daily = returns.mean() / returns.std() * math.sqrt(365)
    print(
        f"{name:34}{value[-1]:7.3f} {yearly:6.2f} {drawdown:7.2f}  {daily:.2f}/"
        f"{weekly.mean() / weekly.std() * math.sqrt(52):.2f}   | chart {CHART[chart]}"
    )


def main() -> None:
    m = Market()
    days = [START + i * DAY for i in range((LAST - START).days + 1)]
    fitted = ma30(m, days, (7, 4, 10), 0, 0, True, True, near=0.01, far=0.2, least=0.002)
    live = ma30(m, days, (14, 8, 21), 9, 9, False, False)
    butterfly = fly(m, days, 0.045)
    buyers = {f"{k} {h:02}:00": trend(m, days, k, h) for k in ("EMA", "SMA") for h in (0, 9)}
    print(f"{'':34}    end  a year%  maxdd%  sharpe d/w")
    show("MA30, fitted", fitted, "MA30")
    show("MA30, the live rule", live, "MA30")
    show("butterfly, wings 4.5%", butterfly, "fly")
    for name, buyer in buyers.items():
        show(f"trend, {name}", buyer, "trend")
    show("P1, fitted MA30", fitted + butterfly, "P1")
    show("P1, live rule", live + butterfly, "P1")
    for name, buyer in buyers.items():
        show(f"P2, fitted MA30, trend {name}", fitted + butterfly + 0.2 * buyer, "P2")


if __name__ == "__main__":
    main()
