"""A generalised loop for variants of the SMA-strike rule, on the real Deribit listing.

Reuses the existing research helpers for pricing (`value`: Black-Scholes at the
volatility of the nearest traded strike, coin-margined) and for crossing costs
(`crossing_costs`). Inputs come from `explore_variants_prep.py`.

A run is a set of independent slots. Each slot holds at most one short option and
reopens whenever it is flat at a daily 09:00 check. A slot says which side it sells
(the trend side, as the service does, or the counter side), how its strike is chosen,
which expiry, how it exits early, and what share of the leverage notional it carries.
The sum of the shares is the total notional; 1.0 is the service's 1x.

Assumptions shared with `service_rule_backtest.run`: fills at the 09:00 index and that
hour's volatility surface; expiry settles at the 09:00 index (the venue settles at
08:00); fees 3 bp of notional per traded leg, none at settlement; a day with no cached
trades reuses the previous day's market. Order size and book depth are not modelled.
"""

from __future__ import annotations

import datetime as dt
import math
import pathlib
import pickle
import sys
from dataclasses import dataclass, field

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import bs
from ma_strike_real_iv import implied_vol

DATA = pathlib.Path(__file__).parent / ".cache" / "explore_variants" / "days.pkl"
FEE = 0.0003
START, SPLIT, END = dt.date(2019, 7, 1), dt.date(2023, 1, 1), dt.date(2026, 11, 28)
IN_END = dt.date(2022, 12, 31)


def load():
    with DATA.open("rb") as fh:
        raw = pickle.load(fh)
    days = raw["days"]
    spots = dict(raw["pre"])
    spots.update({d: v[0] for d, v in days.items()})
    return days, spots, raw["costs"]


@dataclass(frozen=True)
class Slot:
    side: str = "trend"  # trend | counter
    # Strike target as a fraction away from the anchor, positive = further out of the
    # money (put lower, call higher). Anchor "ma" is the average, "spot" is the index.
    offset: float = 0.0
    anchor: str = "ma"
    itm_ok: bool = False  # allow a strike on the wrong side of spot
    target: int = 14
    lo: int = 8
    hi: int = 21
    share: float = 1.0
    delay: int = 0  # first day this slot may open, in days after the start
    # Early exit at a daily check: "strike" (spot crossed the strike, the service's
    # rule), "anchor" (spot crossed the average as it stood at entry), "trend" (today's
    # signal is on the other side), "none" (hold to expiry).
    exit: str = "strike"
    exit_buffer: float = 0.0  # trigger this fraction beyond the exit level
    take_profit: float | None = None  # buy back once this share of premium is earned
    reopen_wait: int = 0  # days to stay flat after an early exit


@dataclass(frozen=True)
class Rule:
    slots: tuple[Slot, ...] = (Slot(),)
    window: int = 30
    kind: str = "sma"  # sma | ema
    leverage: float = 1.0
    lot: float | None = None  # round size down to this many BTC (the service: 0.1)
    # Hysteresis: switch side only when spot is this fraction beyond the average.
    band: float = 0.0


@dataclass
class Held:
    put: bool
    strike: float
    expiry: dt.date
    qty: float
    entry: float  # premium per unit at entry, BTC per BTC notional
    level: float  # exit level
    slot: int


@dataclass
class Result:
    final: float
    cagr: float
    maxdd: float
    worst_day: float
    opens: int
    early: int
    yearly: dict[int, float] = field(default_factory=dict)
    curve: list = field(default_factory=list)
    delta: float = 0.0


def value(spot, surface, put, strike, expiry, day):
    left = (expiry - day).days
    iv = implied_vol(surface, left, strike, put) if left > 0 else 0.0
    return bs(spot, strike, max(left, 0) / 365, iv or 0.5, put) / spot


def delta(spot, strike, expiry, day, surface, put):
    """Black-Scholes delta at entry, a rough gauge of how directional a slot is."""
    left = (expiry - day).days
    iv = implied_vol(surface, left, strike, put) or 0.5
    t = left / 365
    d1 = (math.log(spot / strike) + 0.5 * iv * iv * t) / (iv * math.sqrt(t))
    n = 0.5 * (1 + math.erf(d1 / math.sqrt(2)))
    return n - 1 if put else n


def signals(spots, window, kind):
    out = {}
    days = sorted(spots)
    if kind == "sma":
        for i, d in enumerate(days):
            if i + 1 >= window:
                out[d] = sum(spots[x] for x in days[i - window + 1 : i + 1]) / window
    else:
        alpha, ema = 2 / (window + 1), None
        for i, d in enumerate(days):
            ema = spots[d] if ema is None else alpha * spots[d] + (1 - alpha) * ema
            if i + 1 >= window:
                out[d] = ema
    return out


def pick_expiry(listed, day, slot):
    best = None
    for expiry in listed:
        ahead = (expiry - day).days
        if slot.lo <= ahead <= slot.hi:
            key = (abs(ahead - slot.target), ahead)
            if best is None or key < best[0]:
                best = (key, expiry)
    return best[1] if best else None


def run(data, rule: Rule, start=START, end=END, taker=False, curve=False, floor=0.0) -> Result:
    """`floor`: a minimum half-spread in BTC per BTC notional on every traded leg, so a
    cheap option bought back at a take-profit still pays at least about a tick."""
    days, spots, costs = data
    avg = signals(spots, rule.window, rule.kind)
    equity = 1.0
    held: list[Held | None] = [None] * len(rule.slots)
    wait = [0] * len(rule.slots)
    peak, maxdd, worst, prev = 1.0, 0.0, 0.0, 1.0
    opens = early = 0
    yearly, trace, deltas = {}, [], []
    trend_put = None
    day = start
    while day <= end:
        spot, surface, listed = days[day]
        ma = avg[day]
        sell, buy = (1 + costs[day][0], 1 + costs[day][1]) if taker and day in costs else (1, 1)
        if trend_put is None or abs(spot / ma - 1) > rule.band:
            trend_put = spot > ma
        for i, slot in enumerate(rule.slots):
            h = held[i]
            if h is None:
                continue
            worth = h.qty * value(spot, surface, h.put, h.strike, h.expiry, day)
            if h.expiry <= day:
                equity -= worth
                held[i] = None
                continue
            crossed = (spot <= h.level) if h.put else (spot >= h.level)
            if slot.exit == "trend":
                crossed = trend_put != h.put
            elif slot.exit == "none":
                crossed = False
            done = slot.take_profit is not None and worth <= h.qty * h.entry * (
                1 - slot.take_profit
            )
            if crossed or done:
                paid = max(worth * buy, worth + h.qty * floor) if floor else worth * buy
                equity -= paid + h.qty * FEE
                held[i] = None
                early += 1
                wait[i] = slot.reopen_wait if crossed else 0
        mark = equity - sum(
            h.qty * value(spot, surface, h.put, h.strike, h.expiry, day) for h in held if h
        )
        if day < end:
            for i, slot in enumerate(rule.slots):
                if held[i] is not None or (day - start).days < slot.delay:
                    continue
                if wait[i] > 0:
                    wait[i] -= 1
                    continue
                expiry = pick_expiry(listed, day, slot)
                if expiry is None:
                    continue
                put = trend_put if slot.side == "trend" else not trend_put
                base = ma if slot.anchor == "ma" else spot
                target = base * (1 - slot.offset) if put else base * (1 + slot.offset)
                best = None
                for strike, p, _iv in listed[expiry]:
                    if p != put:
                        continue
                    if not slot.itm_ok and ((strike >= spot) if put else (strike <= spot)):
                        continue
                    key = (abs(strike - target), strike)
                    if best is None or key < best:
                        best = key
                if best is None:
                    continue
                strike = best[1]
                qty = mark * rule.leverage * slot.share
                if rule.lot:
                    qty = int(qty / rule.lot + 1e-9) * rule.lot
                if qty <= 0:
                    continue
                unit = value(spot, surface, put, strike, expiry, day)
                if unit <= 0:
                    continue
                level = strike
                if slot.exit == "anchor":
                    level = ma
                level = level * (1 - slot.exit_buffer) if put else level * (1 + slot.exit_buffer)
                held[i] = Held(put, strike, expiry, qty, unit, level, i)
                deltas.append(abs(delta(spot, strike, expiry, day, surface, put)))
                got = min(qty * unit * sell, qty * (unit - floor)) if floor else qty * unit * sell
                equity += got - qty * FEE
                opens += 1
        mark = equity - sum(
            h.qty * value(spot, surface, h.put, h.strike, h.expiry, day) for h in held if h
        )
        peak = max(peak, mark)
        maxdd = min(maxdd, mark / peak - 1)
        worst = min(worst, mark / prev - 1)
        prev = mark
        yearly[day.year] = mark
        if curve:
            trace.append((day, spot, mark))
        day += dt.timedelta(days=1)
    years = (end - start).days / 365
    # Calendar-year return from the mark at the end of the previous year.
    by_year, last = {}, 1.0
    for y in sorted(yearly):
        by_year[y] = yearly[y] / last - 1
        last = yearly[y]
    mean_delta = sum(deltas) / len(deltas) if deltas else 0.0
    return Result(
        mark, mark ** (1 / years) - 1, maxdd, worst, opens, early, by_year, trace, mean_delta
    )


def fmt(r: Result) -> str:
    return (
        f"cagr {r.cagr * 100:6.1f}% maxdd {r.maxdd * 100:6.1f}% worst {r.worst_day * 100:6.1f}% "
        f"opens {r.opens:4} early {r.early:4} x{r.final:6.2f} delta {r.delta:.2f}"
    )
