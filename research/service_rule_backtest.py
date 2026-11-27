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
import pathlib
import statistics
import sys
from decimal import Decimal

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import bs, call
from ma_strike_real_iv import implied_vol

from arb.core.decision import Action, StrategyParams, decide
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote, Position

CACHE = pathlib.Path(__file__).parent / ".cache"
FEE = 0.0003
EXPIRY_HOUR = 8


def load_day(day: dt.date):
    path = CACHE / f"{day}.json"
    rows = json.loads(path.read_text()) if path.exists() else []
    if not rows:
        return None
    spot = statistics.median(r[3] for r in rows[:25])
    by_contract: dict[tuple[dt.date, float, bool], list[float]] = {}
    surface: dict[int, list[tuple[float, bool, float]]] = {}
    for name, _price, iv, _index, _ts in rows:
        _, code, strike, kind = name.split("-")
        expiry = dt.datetime.strptime(code, "%d%b%y").date()
        if expiry <= day or not iv or iv <= 0:
            continue
        by_contract.setdefault((expiry, float(strike), kind == "P"), []).append(iv / 100)
        surface.setdefault((expiry - day).days, []).append((float(strike), kind == "P", iv / 100))
    now = dt.datetime.combine(day, dt.time(9), dt.UTC)
    quotes = []
    for (expiry, strike, put), ivs in by_contract.items():
        years = (expiry - day).days / 365
        price = Decimal(str(bs(spot, strike, years, statistics.median(ivs), put) / spot))
        if price <= 0:
            continue
        quotes.append(
            OptionQuote(contract_for(expiry, strike, put), price, price, None, price, now)
        )
    return spot, surface, quotes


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


def value(spot, surface, held: OptionContract, day: dt.date) -> float:
    left = (held.expiry.date() - day).days
    put = held.kind is OptionKind.PUT
    strike = float(held.strike)
    iv = implied_vol(surface, left, strike, put) if left > 0 else 0.0
    return bs(spot, strike, max(left, 0) / 365, iv or 0.5, put) / spot


def hourly_spot(first: dt.date, last: dt.date) -> dict[dt.date, list[float]]:
    """Hourly BTC-PERPETUAL highs and lows per check-to-check day, for the intraday stress."""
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
                instrument_name="BTC-PERPETUAL",
                start_timestamp=int(cursor.timestamp() * 1000),
                end_timestamp=int(nxt.timestamp() * 1000),
                resolution=60,
            )
            raw += list(zip(bars["ticks"], bars["high"], bars["low"], strict=True))
            cursor = nxt
        path.write_text(json.dumps(raw))
    out: dict[dt.date, list[float]] = {}
    for ts, high, low in raw:
        # Hours after a 09:00 check belong to that check's day until the next check.
        when = dt.datetime.fromtimestamp(ts / 1000, dt.UTC) - dt.timedelta(hours=9)
        out.setdefault(when.date(), []).extend((high, low))
    return out


def run(data, start, end, params: StrategyParams, hourly=None):
    equity, held, qty, peak, max_dd, mark = 1.0, None, 0.0, 1.0, 0.0, 1.0
    intraday_dd, worst_day, prev_mark = 0.0, 0.0, 1.0
    stats = dict(opened=0, breach=0, expired=0, skipped=0, fees=0.0, premium=0.0, paid=0.0)
    tenors, gaps = [], []
    history: list[DailyPrice] = []
    day = min(data)
    while day <= end:
        if day in data:
            spot, surface, quotes = data[day]
        history = [*history[-40:], DailyPrice(day, Decimal(str(spot)))]
        if day >= start:
            for _ in range(2):  # a close and a reopen may both happen on one day
                position = Position(held, Decimal(str(-qty))) if held else None
                d = decide(day, history, position, quotes, Decimal(str(equity)), params)
                if d.action is Action.AWAIT_SETTLEMENT:
                    payout = qty * value(spot, surface, held, day)
                    equity -= payout
                    stats["paid"] += payout
                    stats["expired"] += 1
                    held = None
                elif d.action is Action.CLOSE:
                    cost = qty * value(spot, surface, held, day)
                    equity -= cost + qty * FEE
                    stats["paid"] += cost
                    stats["fees"] += qty * FEE
                    stats["breach"] += 1
                    held = None
                elif d.action is Action.OPEN and day < end:
                    held, qty = d.contract, float(d.contracts)
                    premium = qty * value(spot, surface, held, day)
                    equity += premium - qty * FEE
                    stats["premium"] += premium
                    stats["fees"] += qty * FEE
                    stats["opened"] += 1
                    tenors.append((held.expiry.date() - day).days)
                    gaps.append(abs(float(held.strike) / float(d.signal.moving_average) - 1))
                    break
                else:
                    stats["skipped"] += d.action is Action.SKIP
                    break
            mark = equity - (qty * value(spot, surface, held, day) if held else 0.0)
            peak = max(peak, mark)
            max_dd = min(max_dd, mark / peak - 1)
            worst_day = min(worst_day, mark / prev_mark - 1)
            prev_mark = mark
            if held and hourly:
                # Worst mark between this check and the next, at today's volatility.
                put, strike = held.kind is OptionKind.PUT, float(held.strike)
                left = (held.expiry.date() - day).days
                iv = implied_vol(surface, left, strike, put) or 0.5
                for price in hourly.get(day, []):
                    low = equity - qty * bs(price, strike, max(left, 0.5) / 365, iv, put) / price
                    intraday_dd = min(intraday_dd, low / peak - 1)
        day += dt.timedelta(days=1)
    years = (end - start).days / 365
    return {
        "pnl": round(mark - 1, 3),
        "cagr%": round((mark ** (1 / years) - 1) * 100, 1),
        "maxdd%": round(max_dd * 100, 1),
        "intraday_dd%": round(intraday_dd * 100, 1),
        "worst_day%": round(worst_day * 100, 1),
        "opened": stats["opened"],
        "breach": stats["breach"],
        "expired": stats["expired"],
        "skip_days": stats["skipped"],
        "avg_tenor": round(statistics.mean(tenors), 1),
        "strike_gap%": round(100 * statistics.mean(gaps), 2),
        "premium": round(stats["premium"], 3),
        "paid": round(stats["paid"], 3),
        "fees": round(stats["fees"], 3),
    }


def params(lo: int, hi: int, target: int, leverage: str = "1.0") -> StrategyParams:
    return StrategyParams(30, lo, hi, target, Decimal(leverage), Decimal("0.25"))


if __name__ == "__main__":
    end, first = dt.date(2026, 11, 24), dt.date(2023, 10, 20)
    data = {}
    for i in range((end - first).days + 1):
        loaded = load_day(first + dt.timedelta(days=i))
        if loaded:
            data[first + dt.timedelta(days=i)] = loaded
    three, one = dt.date(2023, 11, 25), dt.date(2025, 11, 25)
    cases = [
        ("3y target 7d  (4-14)", three, params(4, 14, 7)),
        ("3y target 14d (8-21)", three, params(8, 21, 14)),
        ("3y target 10d (6-17)", three, params(6, 17, 10)),
        ("1y target 14d (8-21)", one, params(8, 21, 14)),
        ("3y target 14d, 2x", three, params(8, 21, 14, "2.0")),
        ("3y target 14d, 3x", three, params(8, 21, 14, "3.0")),
    ]
    hourly = hourly_spot(first, end)
    for name, start, p in cases:
        print(f"{name:22}", run(data, start, end, p, hourly))
