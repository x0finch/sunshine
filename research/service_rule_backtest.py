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
    return spot, surface, build_quotes(day, spot, by_contract), by_contract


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
                instrument_name="BTC-PERPETUAL",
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


def run(data, start, end, params, hourly=None, hourly_check=None, stop_loss=None, allow=None):
    equity, held, qty, peak, max_dd, mark = 1.0, None, 0.0, 1.0, 0.0, 1.0
    intraday_dd, worst_day, prev_mark = 0.0, 0.0, 1.0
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
                elif d.action is Action.OPEN and allow and not allow(day):
                    # An entry filter vetoed today; stay flat and look again tomorrow.
                    stats["skipped"] += 1
                    break
                elif d.action is Action.OPEN and day < end:
                    held, qty = d.contract, float(d.contracts)
                    premium = qty * value(spot, surface, held, day)
                    entry_premium = premium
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
            for index, (opened, high, low) in enumerate(hourly.get(day, []) if hourly else []):
                elapsed = index / 24
                if index and hourly_check and held:
                    put = held.kind is OptionKind.PUT
                    if (opened <= float(held.strike)) if put else (opened >= float(held.strike)):
                        cost = qty * value(opened, surface, held, day, elapsed)
                        equity -= cost + qty * FEE
                        stats["paid"] += cost
                        stats["fees"] += qty * FEE
                        stats["breach"] += 1
                        held = None
                        if hourly_check == "reopen_now" and day < end:
                            now_history = [*history[:-1], DailyPrice(day, Decimal(str(opened)))]
                            d = decide(
                                day,
                                now_history,
                                None,
                                build_quotes(day, opened, by_contract),
                                Decimal(str(equity)),
                                params,
                            )
                            if d.action is Action.OPEN:
                                held, qty = d.contract, float(d.contracts)
                                premium = qty * value(opened, surface, held, day, elapsed)
                                equity += premium - qty * FEE
                                stats["premium"] += premium
                                stats["fees"] += qty * FEE
                                stats["opened"] += 1
                if index and stop_loss and held:
                    # Emergency exit: floating loss on the position against the equity
                    # it was opened with. Trading resumes at the next daily check.
                    worth = qty * value(opened, surface, held, day, elapsed)
                    worst_ratio = max(
                        worst_ratio, (worth - entry_premium) / (equity - entry_premium)
                    )
                    if (worth - entry_premium) / (equity - entry_premium) > stop_loss:
                        equity -= worth + qty * FEE
                        stats["paid"] += worth
                        stats["fees"] += qty * FEE
                        emergencies += 1
                        held = None
                if held:
                    # Worst mark inside the hour, at today's volatility.
                    for price in (high, low):
                        low_mark = equity - qty * value(price, surface, held, day, elapsed)
                        intraday_dd = min(intraday_dd, low_mark / peak - 1)
        day += dt.timedelta(days=1)
    years = (end - start).days / 365
    return {
        "pnl": round(mark - 1, 3),
        "cagr%": round((mark ** (1 / years) - 1) * 100, 1),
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
    two = params(8, 21, 14, "2.0")
    cases = [
        ("1x no stop", three, params(8, 21, 14), None, None),
        ("2x no stop", three, two, None, None),
        ("2x stop 5%", three, two, None, 0.05),
        ("2x stop 7.5%", three, two, None, 0.075),
        ("2x stop 15%", three, two, None, 0.15),
    ]
    hourly = hourly_spot(first, end)
    for name, start, p, check, stop in cases:
        print(f"{name:14}", run(data, start, end, p, hourly, check, stop))
