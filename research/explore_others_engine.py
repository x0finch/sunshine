"""A general replay loop for short-option structures on a coin-margined (inverse) account.

Equity is in BTC. Every option leg is a quantity of BTC notional (negative = sold),
priced each day at the venue's real listing (see `explore_others_data`), at the implied
volatility of the nearest strike that traded in the hour after 09:00 UTC. An optional
inverse perpetual hedge (USD contracts) keeps the account's BTC value flat in spot; it
pays 5 bp per trade and the venue's real hourly funding.

Conventions shared with `service_rule_backtest.run`, so the baseline reproduces:
- the daily check is 09:00 UTC; expiry settles at that check, at intrinsic, no fee;
- 3 bp of notional per option leg traded (here capped at 12.5% of the option price, the
  venue's rule; the cap never binds for the baseline's near-the-money options);
- sizes round down to 0.1 BTC lots on an account that starts at 1 BTC;
- "taker" fills apply the measured median taker discount / markup to mark.

Order size, market impact, margin calls and venue outages are not modelled.
"""

from __future__ import annotations

import bisect
import datetime as dt
import math
import pathlib
import statistics
import sys
from dataclasses import dataclass, field

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_others_data import PRICE_EDGES
from ma_strike_backtest import bs
from ma_strike_real_iv import implied_vol

FEE = 0.0003
FEE_CAP = 0.125
PERP_FEE = 0.0005
LOT = 0.1
DAY = dt.timedelta(days=1)
IS_START, IS_END = dt.date(2019, 7, 1), dt.date(2022, 12, 31)
OOS_START, END = dt.date(2023, 1, 1), dt.date(2026, 11, 28)


def ncdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def bs_delta(spot: float, strike: float, years: float, iv: float, put: bool) -> float:
    if years <= 0 or iv <= 0:
        itm = strike > spot if put else spot > strike
        return (-1.0 if put else 1.0) if itm else 0.0
    d1 = (math.log(spot / strike) + 0.5 * iv * iv * years) / (iv * math.sqrt(years))
    return ncdf(d1) - (1.0 if put else 0.0)


@dataclass
class Leg:
    expiry: dt.date
    strike: float
    put: bool
    qty: float  # BTC notional; negative = sold
    opened: dt.date = None
    premium: float = 0.0  # BTC received (positive) or paid (negative) at entry


@dataclass
class Spec:
    """One strategy variant. See `open_position` and `manage` for what each field does."""

    name: str
    structure: str = "strangle"  # strangle | straddle | put | call | sma | condor
    delta: float = 0.2  # short strike target |delta| (strangle, put, call, condor)
    wing_delta: float = 0.05  # bought wing |delta| (condor)
    lo: int = 8
    hi: int = 21
    target: int = 14
    leverage: float = 1.0  # BTC notional per short side, as a multiple of equity
    breach: bool = False  # close everything at a daily check when a short leg is in the money
    delta_exit: float | None = None  # close everything when a short leg's |delta| passes this
    stop: float | None = None  # close everything when the loss passes stop x premium received
    hedge_hours: tuple[int, ...] | None = None  # hours after the check to re-hedge with the perp
    hedge_band: float = 0.0  # re-hedge only when net delta (x equity) is off by more than this
    stagger: int = 1  # number of overlapping positions, opened on different days
    trend: str | None = None  # "sma": put leg only above the 30-day average, call leg below
    vol_filter: float | None = None  # open only when ATM IV exceeds 14-day realized by this


@dataclass
class Book:
    cash: float = 1.0
    legs: list[Leg] = field(default_factory=list)
    perp: float = 0.0  # USD notional, positive = long
    perp_ref: float = 0.0


class Market:
    def __init__(self, m: dict, cost_mode: str = "mark"):
        self.days = m["days"]
        self.hourly = m["hourly"]
        self.costs = m["costs"]
        self.buckets = m["buckets"]
        self.cost_mode = cost_mode
        self.funding: dict[dt.date, list[float]] = {}
        for ts, rate in sorted(m["funding"].items()):
            when = dt.datetime.fromtimestamp(ts / 1000, dt.UTC) - dt.timedelta(hours=9)
            self.funding.setdefault(when.date(), []).append(rate)
        self.spot = {d: v[0] for d, v in self.days.items()}
        self.sma = {}
        for d in self.spot:
            window = [self.spot.get(d - i * DAY) for i in range(30)]
            if None not in window:
                self.sma[d] = sum(window) / 30

    def value(self, day, spot, leg: Leg, elapsed=0.0) -> float:
        """Option price in BTC per BTC notional."""
        surface = self.days[day][1]
        left = (leg.expiry - day).days - elapsed
        iv = implied_vol(surface, left, leg.strike, leg.put) if left > 0 else 0.0
        return bs(spot, leg.strike, max(left, 0) / 365, iv or 0.5, leg.put) / spot

    def delta_btc(self, day, spot, leg: Leg, elapsed=0.0) -> float:
        """d(BTC value)/dS x S^2, in USD: the perp USD notional that offsets one unit."""
        surface = self.days[day][1]
        left = (leg.expiry - day).days - elapsed
        iv = (implied_vol(surface, left, leg.strike, leg.put) if left > 0 else 0.0) or 0.5
        years = max(left, 0) / 365
        usd = bs(spot, leg.strike, years, iv, leg.put)
        return bs_delta(spot, leg.strike, years, iv, leg.put) * spot - usd

    def fill(self, day, price: float, selling: bool) -> float:
        if self.cost_mode == "mark":
            return price
        if self.cost_mode == "generic":
            c = self.costs.get(day)
            return price * (1 + (c[0] if selling else c[1])) if c else price
        row = self.buckets.get(day, {})
        c = row.get(bisect.bisect_right(PRICE_EDGES, price))
        if c is None:
            g = self.costs.get(day)
            c = g if g else (0.0, 0.0)
        return price * (1 + (c[0] if selling else c[1]))

    def atm_iv(self, day) -> float | None:
        spot, surface, _ = self.days[day]
        return implied_vol(surface, 14, spot, True)

    def realized(self, day, n=14) -> float | None:
        r = [
            math.log(self.spot[day - i * DAY] / self.spot[day - (i + 1) * DAY])
            for i in range(n)
            if day - (i + 1) * DAY in self.spot and day - i * DAY in self.spot
        ]
        return statistics.pstdev(r) * math.sqrt(365) if len(r) > 5 else None


def pick_expiry(listed, day, lo, hi, target):
    expiries = {k[0] for k in listed}
    cands = [
        (abs((e - day).days - target), (e - day).days, e)
        for e in expiries
        if lo <= (e - day).days <= hi
    ]
    return min(cands)[2] if cands else None


def strikes(listed, expiry, put, spot):
    """Out-of-the-money listed strikes of one kind and expiry, with their volatility."""
    return [
        (k[1], iv)
        for k, iv in listed.items()
        if k[0] == expiry and k[2] == put and (k[1] < spot if put else k[1] > spot)
    ]


def by_delta(listed, day, expiry, put, spot, target):
    years = (expiry - day).days / 365
    cands = strikes(listed, expiry, put, spot)
    if not cands:
        return None
    return min(cands, key=lambda s: abs(abs(bs_delta(spot, s[0], years, s[1], put)) - target))[0]


def simulate(market: Market, spec: Spec, start: dt.date, end: dt.date, trace=None) -> dict:
    book = Book()
    stats = dict(opened=0, closed=0, expired=0, fees=0.0, hedge_fees=0.0, funding=0.0, hedges=0)
    marks: list[tuple[dt.date, float]] = []
    last_open: dt.date | None = None
    entry_ref: dict[dt.date, float] = {}  # per opening day: premium received, for the stop

    def size(equity):
        raw = equity * spec.leverage / spec.stagger
        return math.floor(raw / LOT + 1e-9) * LOT

    def trade(leg: Leg, qty: float, day, spot, elapsed=0.0):
        """Change a leg by qty (BTC notional, negative = sell) at fill price."""
        price = market.value(day, spot, leg, elapsed)
        filled = market.fill(day, price, selling=qty < 0)
        fee = abs(qty) * min(FEE, FEE_CAP * price)
        book.cash += -qty * filled - fee
        stats["fees"] += fee
        return -qty * filled

    def mark_to(spot):
        if book.perp:
            book.cash += book.perp * (1 / book.perp_ref - 1 / spot)
        book.perp_ref = spot

    def equity(day, spot, elapsed=0.0):
        mark_to(spot)
        return book.cash + sum(x.qty * market.value(day, spot, x, elapsed) for x in book.legs)

    def hedge(day, spot, elapsed=0.0, force=False):
        mark_to(spot)
        want = -sum(x.qty * market.delta_btc(day, spot, x, elapsed) for x in book.legs)
        eq = equity(day, spot, elapsed)
        if not force and abs(want - book.perp) / spot <= spec.hedge_band * eq:
            return
        diff = want - book.perp
        if abs(diff) < 1e-9:
            return
        fee = abs(diff) / spot * PERP_FEE
        book.cash -= fee
        stats["hedge_fees"] += fee
        stats["hedges"] += 1
        book.perp = want

    def close_group(group: list[Leg], day, spot, elapsed=0.0):
        for leg in group:
            trade(leg, -leg.qty, day, spot, elapsed)
            book.legs.remove(leg)
        stats["closed"] += 1

    def open_position(day, spot, listed):
        nonlocal last_open
        expiry = pick_expiry(listed, day, spec.lo, spec.hi, spec.target)
        if expiry is None:
            return
        if spec.vol_filter is not None:
            iv, rv = market.atm_iv(day), market.realized(day)
            if iv and rv and iv < rv + spec.vol_filter:
                return
        eq = equity(day, spot)
        qty = size(eq)
        if qty <= 0:
            return
        new: list[tuple[float, bool, float]] = []  # strike, put, signed qty
        sma = market.sma.get(day)
        s = spec.structure
        if s == "sma":
            if sma is None:
                return
            put = spot > sma
            cands = strikes(listed, expiry, put, spot)
            if not cands:
                return
            k = min(cands, key=lambda c: (abs(c[0] - sma), c[0]))[0]
            new.append((k, put, -qty))
        elif s == "straddle":
            ks = sorted({k[1] for k in listed if k[0] == expiry})
            if not ks:
                return
            k = min(ks, key=lambda x: abs(x - spot))
            new += [(k, True, -qty), (k, False, -qty)]
        else:
            sides = {"put": [True], "call": [False]}.get(s, [True, False])
            if spec.trend == "sma" and sma is not None:
                sides = [p for p in sides if p == (spot > sma)]
            for put in sides:
                k = by_delta(listed, day, expiry, put, spot, spec.delta)
                if k is None:
                    return
                new.append((k, put, -qty))
                if s == "condor":
                    w = by_delta(listed, day, expiry, put, spot, spec.wing_delta)
                    if w is None or w == k:
                        return
                    new.append((w, put, qty))
        received = 0.0
        for k, put, q in new:
            leg = Leg(expiry, k, put, 0.0, day)
            received += trade(leg, q, day, spot)
            leg.qty = q
            book.legs.append(leg)
        entry_ref[day] = received
        stats["opened"] += 1
        last_open = day

    day = start
    while day <= end:
        if day not in market.days:
            day += DAY
            continue
        spot, _surface, listed = market.days[day]
        # Settle what expires today, at intrinsic.
        for leg in [x for x in book.legs if x.expiry <= day]:
            book.cash += leg.qty * market.value(day, spot, leg)
            book.legs.remove(leg)
            stats["expired"] += 1
        # Daily management, per opening group.
        groups: dict[dt.date, list[Leg]] = {}
        for leg in book.legs:
            groups.setdefault(leg.opened, []).append(leg)
        for opened, group in groups.items():
            shorts = [x for x in group if x.qty < 0]
            itm = any((spot < x.strike) if x.put else (spot > x.strike) for x in shorts)
            worth = sum(x.qty * market.value(day, spot, x) for x in group)
            far = spec.delta_exit is not None and any(
                abs(market.delta_btc(day, spot, x) + market.value(day, spot, x) * spot) / spot
                > spec.delta_exit
                for x in shorts
            )
            lost = spec.stop is not None and -worth > entry_ref.get(opened, 0) * (1 + spec.stop)
            if (spec.breach and itm) or far or lost:
                close_group(group, day, spot)
        # Open: one new group whenever fewer than `stagger` groups are live and the
        # spacing since the last open is at least target / stagger days.
        live = len({x.opened for x in book.legs})
        spacing = max(1, spec.target // spec.stagger)
        if (
            day < end
            and live < spec.stagger
            and (last_open is None or (day - last_open).days >= spacing or live == 0)
        ):
            open_position(day, spot, listed)
        if spec.hedge_hours is not None:
            if book.legs:
                hedge(day, spot, force=spec.hedge_band == 0)
            else:
                _flat_perp(book, spot, stats)
        mark = equity(day, spot)
        marks.append((day, mark))
        if trace is not None:
            trace.append((day, spot, mark, [(x.strike, x.put, x.qty) for x in book.legs]))
        # Through the day: funding, intraday hedges.
        bars = market.hourly.get(day, [])
        rates = market.funding.get(day, [])
        for index, (opened_px, _hi, _lo) in enumerate(bars):
            if book.perp and index < len(rates):
                mark_to(opened_px)
                cost = book.perp / opened_px * rates[index]
                book.cash -= cost
                stats["funding"] += cost
            if index and spec.hedge_hours and index in spec.hedge_hours and book.legs:
                hedge(day, opened_px, index / 24)
        day += DAY
    return summarize(marks, stats, start, end)


def _flat_perp(book: Book, spot: float, stats: dict) -> None:
    if book.perp:
        book.cash += book.perp * (1 / book.perp_ref - 1 / spot)
        fee = abs(book.perp) / spot * PERP_FEE
        book.cash -= fee
        stats["hedge_fees"] += fee
        book.perp = 0.0


def summarize(marks, stats, start, end) -> dict:
    peak, dd, worst, prev = marks[0][1], 0.0, 0.0, None
    yearly: dict[int, list[float]] = {}
    for day, m in marks:
        peak = max(peak, m)
        dd = min(dd, m / peak - 1)
        if prev:
            worst = min(worst, m / prev - 1)
        prev = m
        yearly.setdefault(day.year, []).append(m)
    years = (end - start).days / 365
    final = marks[-1][1]
    by_year, before = {}, 1.0
    for y, ms in sorted(yearly.items()):
        by_year[y] = round((ms[-1] / before - 1) * 100, 1)
        before = ms[-1]
    return {
        "cagr%": round(((final / 1.0) ** (1 / years) - 1) * 100, 1) if final > 0 else -100.0,
        "maxdd%": round(dd * 100, 1),
        "worst_day%": round(worst * 100, 1),
        "trades": stats["opened"],
        "closed_early": stats["closed"],
        "fees": round(stats["fees"], 3),
        "hedge_fees": round(stats["hedge_fees"], 3),
        "funding": round(stats["funding"], 3),
        "years": by_year,
        "final": round(final, 3),
    }
