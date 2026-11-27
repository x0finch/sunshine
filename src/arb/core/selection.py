from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime
from decimal import Decimal

from arb.core.types import OptionKind, OptionQuote


def _tradable(quote: OptionQuote, max_spread_ratio: Decimal) -> bool:
    if quote.bid is None or quote.ask is None:
        return False
    if quote.bid <= 0 or quote.ask < quote.bid:
        return False
    mid = (quote.bid + quote.ask) / 2
    return (quote.ask - quote.bid) / mid <= max_spread_ratio


def is_out_of_the_money(kind: OptionKind, strike: Decimal, spot: Decimal) -> bool:
    return strike < spot if kind is OptionKind.PUT else strike > spot


def select_contract(
    quotes: Iterable[OptionQuote],
    expiry: datetime,
    kind: OptionKind,
    target_strike: Decimal,
    spot: Decimal,
    max_spread_ratio: Decimal,
) -> OptionQuote | None:
    """The listed strike closest to the target that is out of the money and quoted.

    The target is the moving average, which is rarely a listed strike. Staying out of
    the money matters when spot sits right at the average: the nearest strike could
    otherwise land on the wrong side and be breached from the first minute.
    """
    usable = [
        q
        for q in quotes
        if q.contract.expiry == expiry
        and q.contract.kind is kind
        and is_out_of_the_money(kind, q.contract.strike, spot)
        and _tradable(q, max_spread_ratio)
    ]
    if not usable:
        return None
    return min(usable, key=lambda q: (abs(q.contract.strike - target_strike), q.contract.strike))
