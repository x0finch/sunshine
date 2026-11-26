from __future__ import annotations

from decimal import ROUND_DOWN, Decimal

from arb.core.types import OptionContract


def contracts_for_equity(equity: Decimal, leverage: Decimal, contract: OptionContract) -> Decimal:
    """Contracts whose notional (in coin) does not exceed equity * leverage.

    Returns 0 when equity cannot cover the venue's minimum order.
    """
    if equity <= 0:
        return Decimal(0)
    raw = equity * leverage / contract.multiplier
    lots = (raw / contract.lot_size).to_integral_value(rounding=ROUND_DOWN)
    contracts = lots * contract.lot_size
    if contracts < contract.min_quantity:
        return Decimal(0)
    return contracts


def notional(contracts: Decimal, contract: OptionContract) -> Decimal:
    return abs(contracts) * contract.multiplier
