from __future__ import annotations

from collections.abc import Iterable
from datetime import date
from decimal import Decimal

from arb.core.expiry import select_expiry
from arb.core.types import OptionContract


def watchlist(
    contracts: Iterable[OptionContract],
    family: str,
    centre: Decimal,
    today: date,
    min_days: int,
    max_days: int,
    target_days: int,
    strikes_per_side: int,
    held: Iterable[str] = (),
) -> set[str]:
    """Instrument ids worth a live feed: what today's decision could pick, plus what is held.

    A venue throttles a client that subscribes to a whole option chain. The decision
    trades one expiry, chosen by the same rule used here, and the strike nearest
    `centre`; the neighbours are kept because the nearest one may be unquoted or on the
    wrong side of spot, and both kinds because the side is only known at decision time.
    """
    listed = [c for c in contracts if c.family == family]
    expiry = select_expiry(today, (c.expiry for c in listed), min_days, max_days, target_days)
    wanted = set(held)
    for kind in {c.kind for c in listed}:
        group = [c for c in listed if c.expiry == expiry and c.kind is kind]
        below = sorted((c for c in group if c.strike <= centre), key=lambda c: -c.strike)
        above = sorted((c for c in group if c.strike > centre), key=lambda c: c.strike)
        for contract in (*below[:strikes_per_side], *above[:strikes_per_side]):
            wanted.add(contract.instrument_id)
    return wanted
