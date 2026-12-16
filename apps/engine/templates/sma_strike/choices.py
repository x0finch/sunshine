"""The seller's commands: what a human may choose on its run page, and what each choice sets.

Three commands, each a row of buttons: 杠杆 (the notional sold, as a multiple of equity),
到期天数 (the tenor it aims for) and 价差上限 (the widest spread it sells at). A choice is kept
in the strategy's own storage and used from its next open; an open already being worked keeps
the terms it started with. Pure functions: the strategy only stores and applies them.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation

from rule import Params

KEY = "choices"


@dataclass(frozen=True, slots=True)
class Choice:
    name: str
    description: str
    # Each button: its callback data and the words on it.
    buttons: tuple[tuple[str, str], ...]


LEVERAGE = Choice("leverage", "杠杆", (("1", "1 倍"), ("1.5", "1.5 倍"), ("2", "2 倍")))
EXPIRY = Choice("expiry_days", "到期天数", (("7", "7 天"), ("14", "14 天"), ("21", "21 天")))
SPREAD = Choice("max_spread", "价差上限", (("0.1", "10%"), ("0.25", "25%"), ("0.5", "50%")))
CHOICES = (LEVERAGE, EXPIRY, SPREAD)
# Around the tenor it aims for, the expiries it accepts: 14 gives the backtest's 8 to 21.
EARLIER, LATER = 6, 7


def by_name(name: str) -> Choice | None:
    return next((c for c in CHOICES if c.name == name), None)


def parse(raw: str | None) -> dict[str, str]:
    """The choices kept in storage; anything unreadable or unknown is left out."""
    if raw is None:
        return {}
    try:
        kept = json.loads(raw)
    except ValueError:
        return {}
    if not isinstance(kept, dict):
        return {}
    out: dict[str, str] = {}
    for name, data in kept.items():
        choice = by_name(str(name))
        if choice is not None and data in {d for d, _ in choice.buttons}:
            out[choice.name] = str(data)
    return out


def dump(chosen: dict[str, str]) -> str:
    return json.dumps(dict(sorted(chosen.items())))


def apply(params: Params, chosen: dict[str, str]) -> Params:
    """The settings' parameters with the human's choices in place."""
    out = params
    if LEVERAGE.name in chosen:
        out = replace(out, leverage=Decimal(chosen[LEVERAGE.name]))
    if EXPIRY.name in chosen:
        days = int(chosen[EXPIRY.name])
        out = replace(out, target_days=days, min_days=max(1, days - EARLIER), max_days=days + LATER)
    if SPREAD.name in chosen:
        out = replace(out, max_spread_ratio=Decimal(chosen[SPREAD.name]))
    return out


def current(params: Params, choice: Choice) -> str | None:
    """The button in force for `params`, or None when the value in force is none of them (a
    setting the human has not overridden yet)."""
    value: Decimal | int
    if choice is LEVERAGE:
        value = params.leverage
    elif choice is EXPIRY:
        value = params.target_days
    else:
        value = params.max_spread_ratio
    for data, _ in choice.buttons:
        try:
            if Decimal(data) == Decimal(value):
                return data
        except InvalidOperation:
            continue
    return None


def words(choice: Choice, data: str) -> str:
    return next(text for d, text in choice.buttons if d == data)


def next_decision(now: datetime, check_time: time, decided_today: bool) -> datetime:
    """When the seller next decides: today's check time if still ahead, now if it has passed
    and today is undecided, else tomorrow's."""
    today: date = now.astimezone(UTC).date()
    due = datetime.combine(today, check_time, tzinfo=UTC)
    if now < due and not decided_today:
        return due
    if now >= due and not decided_today:
        # Due already and not done: it decides as soon as its data is ready.
        return now
    return due + timedelta(days=1)
