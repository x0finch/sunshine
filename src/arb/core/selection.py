from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

from arb.core.types import OptionKind, OptionQuote


@dataclass(frozen=True, slots=True)
class DeltaBand:
    low: Decimal
    high: Decimal

    def contains(self, abs_delta: Decimal) -> bool:
        return self.low <= abs_delta <= self.high


@dataclass(frozen=True, slots=True)
class SelectionParams:
    target_delta: Decimal
    band: DeltaBand
    wide_band: DeltaBand
    max_spread_ratio: Decimal


@dataclass(frozen=True, slots=True)
class Selection:
    quote: OptionQuote
    widened: bool


def _tradable(quote: OptionQuote, max_spread_ratio: Decimal) -> bool:
    if quote.delta is None or quote.bid is None or quote.ask is None:
        return False
    if quote.bid <= 0 or quote.ask < quote.bid:
        return False
    mid = (quote.bid + quote.ask) / 2
    return (quote.ask - quote.bid) / mid <= max_spread_ratio


def select_contract(
    quotes: Iterable[OptionQuote],
    expiry: datetime,
    kind: OptionKind,
    params: SelectionParams,
) -> Selection | None:
    """Closest |delta| to target inside the band; fall back once to the wide band."""
    usable = [
        q
        for q in quotes
        if q.contract.expiry == expiry
        and q.contract.kind is kind
        and _tradable(q, params.max_spread_ratio)
    ]

    def best(band: DeltaBand) -> OptionQuote | None:
        in_band = [q for q in usable if q.delta is not None and band.contains(abs(q.delta))]
        if not in_band:
            return None
        return min(
            in_band,
            key=lambda q: (
                abs(abs(q.delta or Decimal(0)) - params.target_delta),
                q.contract.strike,
            ),
        )

    hit = best(params.band)
    if hit is not None:
        return Selection(quote=hit, widened=False)
    hit = best(params.wide_band)
    if hit is not None:
        return Selection(quote=hit, widened=True)
    return None
