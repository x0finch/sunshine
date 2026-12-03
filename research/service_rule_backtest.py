"""Backtest of the service's own decision code on real Deribit option trades.

Unlike `ma_strike_real_iv.py`, which prices an ideal contract (strike exactly at the
average, exact tenor), this feeds `arb.core.decision.decide` the contracts that really
traded each day, so listed expiries, listed strikes and the out-of-the-money rule all
apply. Fills are at the traded implied volatility: no bid-ask spread, no partial fills.
Only contracts that printed in the hour after the check time count as listed.

    uv run python research/service_rule_backtest.py
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import pathlib
import statistics
import sys
import urllib.request
from decimal import Decimal

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import bs, call
from ma_strike_real_iv import implied_vol

from arb.core.decision import Action, StrategyParams, decide
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote, Position

CURRENCY = os.environ.get("BACKTEST_CCY", "BTC")
CACHE = pathlib.Path(__file__).parent / ".cache" / ("" if CURRENCY == "BTC" else CURRENCY)
FEE = 0.0003
# Deribit lists some underlyings under a shared currency (SOL_USDC under USDC): keep one.
UNDERLYING = os.environ.get("BACKTEST_UNDERLYING", "")
FEAR_GREED_URL = "https://api.alternative.me/fng/?limit=0"
EXPIRY_HOUR = 8
# How far from spot and how far out a listed contract is still considered.
GRID_WIDTH = 0.3
GRID_DAYS = 28
CROSSING_DAYS = 30
CROSSING_TENOR = (5, 25)
CROSSING_MONEYNESS = 0.15


def load_day(day: dt.date):
    path = CACHE / f"{day}.json"
    rows = json.loads(path.read_text()) if path.exists() else []
    rows = [r for r in rows if r[0].startswith(UNDERLYING)]
    if not rows:
        return None
    spot = statistics.median(r[3] for r in rows[:25])
    by_contract: dict[tuple[dt.date, float, bool], list[float]] = {}
    surface: dict[int, list[tuple[float, bool, float]]] = {}
    for name, _price, iv, *_ in rows:
        if not name.startswith(UNDERLYING):
            continue
        _, code, strike, kind = name.split("-")
        expiry = dt.datetime.strptime(code, "%d%b%y").date()
        if expiry <= day or not iv or iv <= 0:
            continue
        by_contract.setdefault((expiry, float(strike), kind == "P"), []).append(iv / 100)
        surface.setdefault((expiry - day).days, []).append((float(strike), kind == "P", iv / 100))
    return spot, surface, build_quotes(day, spot, by_contract), by_contract


def with_real_listing(data):
    """The same days with the contracts the venue really listed at the check time.

    A listed contract that did not trade in the hour is priced at the volatility of the
    nearest strike that did.
    """
    by_expiry: dict[dt.date, list[tuple[float, bool, int]]] = {}
    for name, created, _expires in json.loads((CACHE / "instruments.json").read_text()):
        if not name.startswith(UNDERLYING):
            continue
        _, code, strike, kind = name.split("-")
        expiry = dt.datetime.strptime(code, "%d%b%y").date()
        by_expiry.setdefault(expiry, []).append((float(strike), kind == "P", created))
    done: dict[int, tuple] = {}
    out = {}
    for day, loaded in data.items():
        if id(loaded) not in done:
            spot, surface, _quotes, _traded = loaded
            check = dt.datetime.combine(day, dt.time(9), dt.UTC).timestamp() * 1000
            listed = {}
            for ahead in range(1, GRID_DAYS + 1):
                expiry = day + dt.timedelta(days=ahead)
                for strike, put, created in by_expiry.get(expiry, []):
                    iv = implied_vol(surface, ahead, strike, put)
                    if created <= check and iv and abs(strike / spot - 1) <= GRID_WIDTH:
                        listed[(expiry, strike, put)] = [iv]
            done[id(loaded)] = (spot, surface, build_quotes(day, spot, listed), listed)
        out[day] = done[id(loaded)]
    return out


def crossing_costs(first: dt.date, last: dt.date) -> dict[dt.date, tuple[float, float]]:
    """Per day: how far below the mark takers sold, and above it they bought.

    The median over the previous `CROSSING_DAYS` days of trades in contracts like the
    ones the rule sells: near the money, one to four weeks out.
    """
    daily: dict[dt.date, tuple[list[float], list[float]]] = {}
    day = first
    while day <= last:
        path = CACHE / f"{day}.json"
        sells, buys = [], []
        for name, price, _iv, index, _ts, side, mark, _amount in (
            json.loads(path.read_text()) if path.exists() else []
        ):
            if not name.startswith(UNDERLYING):
                continue
            _, code, strike, _kind = name.split("-")
            ahead = (dt.datetime.strptime(code, "%d%b%y").date() - day).days
            near = abs(float(strike) / index - 1) <= CROSSING_MONEYNESS
            if mark and CROSSING_TENOR[0] <= ahead <= CROSSING_TENOR[1] and near:
                (sells if side == "sell" else buys).append(price / mark - 1)
        daily[day] = (sells, buys)
        day += dt.timedelta(days=1)
    out = {}
    for day in daily:
        window = [daily.get(day - dt.timedelta(days=i), ([], [])) for i in range(CROSSING_DAYS)]
        sells = [x for w in window for x in w[0]]
        buys = [x for w in window for x in w[1]]
        if sells and buys:
            out[day] = (statistics.median(sells), statistics.median(buys))
    return out


def build_quotes(day: dt.date, spot: float, by_contract) -> list[OptionQuote]:
    now = dt.datetime.combine(day, dt.time(9), dt.UTC)
    quotes = []
    for (expiry, strike, put), ivs in by_contract.items():
        years = (expiry - day).days / 365
        price = Decimal(str(bs(spot, strike, years, statistics.median(ivs), put) / spot))
        if price > 0:
            quotes.append(
                OptionQuote(contract_for(expiry, strike, put), price, price, None, price, now)
            )
    return quotes


def contract_for(expiry: dt.date, strike: float, put: bool) -> OptionContract:
    return OptionContract(
        instrument_id=f"BTC-{expiry:%y%m%d}-{strike:.0f}-{'P' if put else 'C'}.DERIBIT",
        family="BTC-USD",
        kind=OptionKind.PUT if put else OptionKind.CALL,
        strike=Decimal(str(strike)),
        expiry=dt.datetime.combine(expiry, dt.time(EXPIRY_HOUR), dt.UTC),
        multiplier=Decimal(1),
        lot_size=Decimal("0.1"),
        min_quantity=Decimal("0.1"),
        price_tick=Decimal("0.0001"),
    )


def value(spot, surface, held: OptionContract, day: dt.date, elapsed: float = 0.0) -> float:
    left = (held.expiry.date() - day).days - elapsed
    put = held.kind is OptionKind.PUT
    strike = float(held.strike)
    iv = implied_vol(surface, left, strike, put) if left > 0 else 0.0
    return bs(spot, strike, max(left, 0) / 365, iv or 0.5, put) / spot


def pick_wing(quotes, short: OptionContract, wing: float | None) -> OptionContract | None:
    """The same-expiry option about `wing` further out of the money than the one sold."""
    if not wing:
        return None
    put = short.kind is OptionKind.PUT
    target = float(short.strike) * (1 - wing if put else 1 + wing)
    further = [
        q.contract
        for q in quotes
        if q.contract.expiry == short.expiry
        and q.contract.kind is short.kind
        and ((float(q.contract.strike) <= target) if put else (float(q.contract.strike) >= target))
    ]
    return min(further, key=lambda c: abs(float(c.strike) - target), default=None)


def hourly_spot(first: dt.date, last: dt.date) -> dict[dt.date, list[float]]:
    """Hourly BTC-PERPETUAL bars per check-to-check day, the first one opening at 09:00."""
    path = CACHE / "hourly.json"
    if path.exists():
        raw = json.loads(path.read_text())
    else:
        raw, cursor = [], dt.datetime.combine(first, dt.time(), dt.UTC)
        stop = dt.datetime.combine(last + dt.timedelta(days=2), dt.time(), dt.UTC)
        while cursor < stop:
            nxt = min(cursor + dt.timedelta(days=150), stop)
            bars = call(
                "get_tradingview_chart_data",
                instrument_name=f"{CURRENCY}-PERPETUAL",
                start_timestamp=int(cursor.timestamp() * 1000),
                end_timestamp=int(nxt.timestamp() * 1000),
                resolution=60,
            )
            raw += list(zip(bars["ticks"], bars["open"], bars["high"], bars["low"], strict=True))
            cursor = nxt
        path.write_text(json.dumps(raw))
    out: dict[dt.date, list[tuple[float, float, float]]] = {}
    for ts, opened, high, low in sorted(raw):
        # Hours after a 09:00 check belong to that check's day until the next check.
        when = dt.datetime.fromtimestamp(ts / 1000, dt.UTC) - dt.timedelta(hours=9)
        out.setdefault(when.date(), []).append((opened, high, low))
    return out


def run(
    data,
    start,
    end,
    params,
    hourly=None,
    hourly_check=None,
    stop_loss=None,
    allow=None,
    linear=False,
    check_hours=None,
    trace=None,
    wing=None,
    crossing=None,
    crossing_share=1.0,
):
    """Replay the daily rule. `linear` keeps the account in USD instead of coin.

    A USD-margined account starts with one coin's worth of dollars, so both modes begin
    at the same notional; premiums, payouts and fees are then dollars, and the result
    carries no exposure to the coin's own price.
    """
    base = next(v[0] for d, v in sorted(data.items()) if d >= start) if linear else 1.0
    equity, held, qty, peak, max_dd, mark = base, None, 0.0, base, 0.0, base
    intraday_dd, worst_day, prev_mark = 0.0, 0.0, base

    def unit(price):
        return price if linear else 1.0

    def worth_of(price, elapsed=0.0):
        # With a bought wing the position is a spread: every premium, buy-back, payout
        # and mark is the short leg less the long one.
        short = value(price, surface, held, day, elapsed)
        cover = value(price, surface, hedge, day, elapsed) if hedge else 0.0
        return qty * (short - cover) * unit(price)

    def fee(price):
        return qty * FEE * (2 if hedge else 1) * unit(price)

    def sell():
        # What a sale really fetched against the mark, from that month's taker sells.
        return 1 + crossing[day][0] * crossing_share if crossing and day in crossing else 1.0

    def buy():
        return 1 + crossing[day][1] * crossing_share if crossing and day in crossing else 1.0

    hedge = None

    entry_premium, emergencies, worst_ratio = 0.0, 0, 0.0
    stats = dict(opened=0, breach=0, expired=0, skipped=0, fees=0.0, premium=0.0, paid=0.0)
    tenors, gaps = [], []
    history: list[DailyPrice] = []
    day = min(data)
    while day <= end:
        if day in data:
            spot, surface, quotes, by_contract = data[day]
        history = [*history[-40:], DailyPrice(day, Decimal(str(spot)))]
        if day >= start:
            for _ in range(2):  # a close and a reopen may both happen on one day
                position = Position(held, Decimal(str(-qty))) if held else None
                d = decide(
                    day, history, position, quotes, Decimal(str(equity / unit(spot))), params
                )
                if d.action is Action.AWAIT_SETTLEMENT:
                    payout = worth_of(spot)
                    equity -= payout
                    stats["paid"] += payout
                    stats["expired"] += 1
                    held = None
                elif d.action is Action.CLOSE:
                    cost = worth_of(spot)
                    equity -= cost * buy() + fee(spot)
                    stats["paid"] += cost
                    stats["fees"] += fee(spot)
                    stats["breach"] += 1
                    held = None
                elif d.action is Action.OPEN and allow and not allow(day):
                    # An entry filter vetoed today; stay flat and look again tomorrow.
                    stats["skipped"] += 1
                    break
                elif d.action is Action.OPEN and day < end:
                    held, qty = d.contract, float(d.contracts)
                    hedge = pick_wing(quotes, held, wing)
                    premium = worth_of(spot)
                    entry_premium = premium
                    equity += premium * sell() - fee(spot)
                    stats["premium"] += premium
                    stats["fees"] += fee(spot)
                    stats["opened"] += 1
                    tenors.append((held.expiry.date() - day).days)
                    gaps.append(abs(float(held.strike) / float(d.signal.moving_average) - 1))
                    break
                else:
                    stats["skipped"] += d.action is Action.SKIP
                    break
            mark = equity - (worth_of(spot) if held else 0.0)
            peak = max(peak, mark)
            max_dd = min(max_dd, mark / peak - 1)
            worst_day = min(worst_day, mark / prev_mark - 1)
            prev_mark = mark
            if trace is not None:
                trace.append((day, spot, mark / base, held.instrument_id if held else None))
            for index, (opened, high, low) in enumerate(hourly.get(day, []) if hourly else []):
                elapsed = index / 24
                due = check_hours is None or index in check_hours
                if index and hourly_check and held and due:
                    put = held.kind is OptionKind.PUT
                    if (opened <= float(held.strike)) if put else (opened >= float(held.strike)):
                        cost = worth_of(opened, elapsed)
                        equity -= cost * buy() + fee(opened)
                        stats["paid"] += cost
                        stats["fees"] += fee(opened)
                        stats["breach"] += 1
                        held = None
                        if hourly_check == "reopen_now" and day < end:
                            now_history = [*history[:-1], DailyPrice(day, Decimal(str(opened)))]
                            d = decide(
                                day,
                                now_history,
                                None,
                                build_quotes(day, opened, by_contract),
                                Decimal(str(equity / unit(opened))),
                                params,
                            )
                            if d.action is Action.OPEN:
                                held, qty = d.contract, float(d.contracts)
                                hedge = pick_wing(quotes, held, wing)
                                premium = worth_of(opened, elapsed)
                                equity += premium * sell() - fee(opened)
                                stats["premium"] += premium
                                stats["fees"] += fee(opened)
                                stats["opened"] += 1
                if index and stop_loss and held:
                    # Emergency exit: floating loss on the position against the equity
                    # it was opened with. Trading resumes at the next daily check.
                    worth = worth_of(opened, elapsed)
                    worst_ratio = max(
                        worst_ratio, (worth - entry_premium) / (equity - entry_premium)
                    )
                    if (worth - entry_premium) / (equity - entry_premium) > stop_loss:
                        equity -= worth * buy() + fee(opened)
                        stats["paid"] += worth
                        stats["fees"] += fee(opened)
                        emergencies += 1
                        held = None
                if held:
                    # Worst mark inside the hour, at today's volatility.
                    for price in (high, low):
                        low_mark = equity - worth_of(price, elapsed)
                        intraday_dd = min(intraday_dd, low_mark / peak - 1)
        day += dt.timedelta(days=1)
    years = (end - start).days / 365
    return {
        "pnl": round(mark / base - 1, 3),
        "cagr%": round(((mark / base) ** (1 / years) - 1) * 100, 1),
        "maxdd%": round(max_dd * 100, 1),
        "intraday_dd%": round(intraday_dd * 100, 1),
        "worst_day%": round(worst_day * 100, 1),
        "emergency": emergencies,
        "worst_position_loss%": round(worst_ratio * 100, 1),
        "opened": stats["opened"],
        "breach": stats["breach"],
        "expired": stats["expired"],
        "skip_days": stats["skipped"],
        "avg_tenor": round(statistics.mean(tenors), 1),
        "strike_gap%": round(100 * statistics.mean(gaps), 2),
        "premium": round(stats["premium"] / base, 3),
        "paid": round(stats["paid"] / base, 3),
        "fees": round(stats["fees"] / base, 3),
    }


def params(lo: int, hi: int, target: int, leverage: str = "1.0") -> StrategyParams:
    return StrategyParams(30, lo, hi, target, Decimal(leverage), Decimal("0.25"))


def entry_filters(data, hourly):
    """The entry filters that were tried: each returns True when opening is allowed."""
    spot = {d: v[0] for d, v in data.items()}
    iv = {d: implied_vol(v[1], 14, v[0], True) for d, v in data.items()}
    day = dt.timedelta(days=1)

    def realized(d, n=14):
        r = [
            math.log(spot[d - i * day] / spot[d - (i + 1) * day])
            for i in range(n)
            if d - (i + 1) * day in spot
        ]
        return statistics.pstdev(r) * math.sqrt(365) if len(r) > 5 else None

    def iv_change(d, n=3):
        before = iv.get(d - n * day)
        return iv[d] / before - 1 if before and iv[d] else 0.0

    def iv_rank(d, n=90):
        past = [x for i in range(1, n + 1) if (x := iv.get(d - i * day))]
        return sum(x < iv[d] for x in past) / len(past) if len(past) > 20 and iv[d] else 0.5

    def move(d):
        before = spot.get(d - day)
        return abs(spot[d] / before - 1) if before else 0.0

    def day_range(d):
        bars = hourly.get(d - day, [])
        return max(b[1] for b in bars) / min(b[2] for b in bars) - 1 if bars else 0.0

    fng: dict[dt.date, int] = {}
    try:
        request = urllib.request.Request(FEAR_GREED_URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=20) as response:
            for row in json.load(response)["data"]:
                when = dt.datetime.fromtimestamp(int(row["timestamp"]), dt.UTC).date()
                fng[when] = int(row["value"])
    except OSError as exc:
        print("fear and greed index unavailable:", type(exc).__name__)

    def fear(d):
        return fng.get(d) or fng.get(d - day) or 50

    filters = {
        "none": None,
        "IV > 14d realized vol": lambda d: realized(d) is None or (iv[d] or 0) > realized(d),
        "IV > realized + 5 pts": lambda d: realized(d) is None or (iv[d] or 0) > realized(d) + 0.05,
        "IV 3d change < +15%": lambda d: iv_change(d) < 0.15,
        "IV rank(90d) >= 50%": lambda d: iv_rank(d) >= 0.5,
        "IV rank(90d) >= 20%": lambda d: iv_rank(d) >= 0.2,
        "prior day |move| < 4%": lambda d: move(d) < 0.04,
        "prior day range < 6%": lambda d: day_range(d) < 0.06,
    }
    if fng:
        filters |= {
            "fear&greed > 20": lambda d: fear(d) > 20,
            "fear&greed 25..75": lambda d: 25 <= fear(d) <= 75,
            "fear&greed < 75": lambda d: fear(d) < 75,
        }
    return filters


def main() -> None:
    end, first = dt.date(2026, 11, 24), dt.date(2023, 10, 20)
    three, one, split = dt.date(2023, 11, 25), dt.date(2025, 11, 25), dt.date(2025, 5, 25)
    data = {}
    for i in range((end - first).days + 1):
        day = first + dt.timedelta(days=i)
        # A day with no cached trades reuses the previous day's market.
        loaded = load_day(day) or data.get(day - dt.timedelta(days=1))
        if loaded:
            data[day] = loaded
    hourly = hourly_spot(first, end)

    def show(title, rows):
        print(f"\n## {title}")
        for name, result in rows:
            keep = (
                "cagr%",
                "maxdd%",
                "intraday_dd%",
                "worst_day%",
                "opened",
                "breach",
                "expired",
                "emergency",
                "worst_position_loss%",
                "skip_days",
            )
            print(f"{name:30}", {k: result[k] for k in keep})

    def case(start, lo, hi, target, lev="1.0", check=None, stop=None, allow=None, until=end):
        return run(data, start, until, params(lo, hi, target, lev), hourly, check, stop, allow)

    show(
        "Tenor and leverage, 3 years",
        [
            ("7d (4-14) 1x", case(three, 4, 14, 7)),
            ("14d (8-21) 1x", case(three, 8, 21, 14)),
            ("14d (8-21) 2x", case(three, 8, 21, 14, "2.0")),
            ("14d (8-21) 3x", case(three, 8, 21, 14, "3.0")),
            ("14d (8-21) 1x, last year", case(one, 8, 21, 14)),
        ],
    )
    show(
        "Hourly breach check, 3 years, 14d",
        [
            (f"{lev[0]}x {label}", case(three, 8, 21, 14, lev, check))
            for lev in ("1.0", "2.0")
            for label, check in (
                ("daily", None),
                ("hourly, reopen now", "reopen_now"),
                ("hourly, reopen 09:00", "reopen_next"),
            )
        ],
    )
    show(
        "Emergency close line, 3 years, 14d",
        [
            (
                f"{lev[0]}x stop {'none' if stop > 1 else f'{stop:.1%}'}",
                case(three, 8, 21, 14, lev, None, stop),
            )
            for lev in ("1.0", "2.0", "3.0")
            for stop in (9.0, 0.05, 0.075, 0.10, 0.15)
        ],
    )
    print("\n## Entry filters, 14d 2x: 3 years | first half | second half (cagr%)")
    for name, allow in entry_filters(data, hourly).items():
        full = case(three, 8, 21, 14, "2.0", allow=allow)
        a = case(three, 8, 21, 14, "2.0", allow=allow, until=split)
        b = case(split, 8, 21, 14, "2.0", allow=allow)
        print(
            f"{name:26} cagr {full['cagr%']:5} maxdd {full['maxdd%']:6} "
            f"vetoed {full['skip_days']:4} | {a['cagr%']:5} | {b['cagr%']:5}"
        )


if __name__ == "__main__":
    main()
