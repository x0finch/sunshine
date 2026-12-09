"""Whether a strategy may start: its subaccount holds nothing its own orders do not explain.

Checked by the trusted process (a hosted strategy's warden, a remote strategy's host) before
it opens the strategy's order socket, for every strategy alike. A position or a working order
the strategy's items do not account for (one placed by hand, by another app on the same
subaccount, or left by an earlier path that wrote no items) would be traded around by code
that does not know it, and would fail the daily reconciliation later. So the strategy does
not start: the process says why, once, then every `REMIND_EVERY` while it lasts, and starts
it as soon as the subaccount is explained. The risk layer runs meanwhile.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable, Sequence
from datetime import datetime
from decimal import Decimal

from arb.core.types import OptionContract, Position
from arb.hosted.guard import BOOK_ITEMS, REMIND_EVERY, Orders, local_book
from arb.items.codec import client_order_id
from arb.runtime.okx_rest import WorkingOrder

log = logging.getLogger(__name__)


def unexplained(
    venue_positions: Iterable[Position],
    working: Iterable[WorkingOrder],
    orders: Orders,
    contract: Callable[[str], OptionContract | None],
    now: datetime,
) -> list[str]:
    """What the subaccount holds that the strategy's items do not explain; empty if nothing.

    A position counts when the venue holds a different number of contracts than the
    strategy's orders filled; a working order when its client order id is not one of the
    strategy's items.
    """
    book = {_symbol(p): p.contracts for p in local_book(orders, contract, now)}
    out = []
    for position in venue_positions:
        if position.contract.expiry <= now:
            continue
        symbol = _symbol(position)
        mine = book.get(symbol, Decimal(0))
        if position.contracts != mine:
            out.append(f"a position of {position.contracts:f} {symbol}; its orders filled {mine:f}")
    ids = {client_order_id(i) for i in orders.states()}
    ids |= {client_order_id(w.id) for w in orders.history(BOOK_ITEMS)}
    for order in working:
        if order.client_order_id not in ids:
            named = order.client_order_id or "no client order id"
            out.append(
                f"a working {order.side} of {order.size:f} {order.instrument} ({named}),"
                " not one of its orders"
            )
    return out


def _symbol(position: Position) -> str:
    """The venue's symbol, without the framework's venue suffix."""
    return position.contract.instrument_id.split(".", 1)[0]


class StartCheck:
    def __init__(
        self,
        strategy: str,
        positions: Callable[[], Sequence[Position]],
        working: Callable[[], Sequence[WorkingOrder]],
        orders: Orders,
        contract: Callable[[str], OptionContract | None],
        alert: Callable[[str], None],
    ) -> None:
        self._strategy = strategy
        self._positions = positions
        self._working = working
        self._orders = orders
        self._contract = contract
        self._alert = alert
        self._said: tuple[str, datetime] | None = None

    def ready(self, now: datetime) -> bool:
        """True once the subaccount is explained; until then, says why at the reminder pace."""
        try:
            found = unexplained(
                self._positions(), self._working(), self._orders, self._contract, now
            )
        except Exception as error:
            log.exception(f"{self._strategy}: subaccount could not be read")
            found = [f"the subaccount could not be read ({type(error).__name__})"]
        if not found:
            if self._said is not None:
                self._alert(f"{self._strategy} starts: its subaccount is now explained")
            self._said = None
            return True
        text = (
            f"{self._strategy} does not start: its subaccount holds what its orders do not"
            " explain: " + "; ".join(found)
        )
        if self._said is None or (self._said[0] != text or now - self._said[1] >= REMIND_EVERY):
            again = self._said is not None and self._said[0] == text
            self._alert(("still: " if again else "") + text)
            self._said = (text, now)
        return False
