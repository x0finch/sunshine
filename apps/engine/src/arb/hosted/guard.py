"""What a strategy's trusted process does around its orders, the same for every strategy.

Every warden and remote host runs one: it reports each new fill the signer's receipts show,
keeps the strategy's opens paused while its pause command says so, and runs the close-all
facility (立刻平仓, `sunshine.close_all`): one order at a time for each position the venue
shows, a buy at the ask for a short and a sell at the bid for a long. Each close is an
ordinary order the human approves at the signer; while one runs, the desk takes no order of
the strategy's but a cancel.

It judges no risk: every order is approved by a human with a passkey, and what a
strategy may do is its own business. It does not hold the venue's positions against the
strategy's own orders: a strategy keeps its own book, and the subaccount is its alone.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Protocol

from arb.hosted.desk import OWN_PREFIX
from arb.hosted.router import Rejection, Routed
from arb.items.broker import chain
from arb.items.client import AT_VENUE, FINAL, ItemState, Written
from arb.orders import Instrument, Intent, OrderIntent, Position, Quote, new_request_id
from arb.store.records import FillRecord, Store

log = logging.getLogger(__name__)

# A new close waits this long after the last one ended, so the venue's positions, read
# again after a few seconds (`restview.FRESH_SECS`), include what it filled.
SETTLE = timedelta(seconds=10)
# A close at the venue is repriced to the book at most this often: each reprice is an item
# the signing machine may hold for a human. One not sent yet is never repriced, so a human
# approving it never has it voided under them.
REPRICE_EVERY = timedelta(seconds=30)
# A problem the warden cannot fix alone is said once, then again at this pace while it lasts.
REMIND_EVERY = timedelta(minutes=15)
# How many of the strategy's latest items are read for its fills and working closes.
BOOK_ITEMS = 1000


class Events(Protocol):
    def fill(self, fill: FillRecord) -> None: ...
    def alert(self, message: str) -> None: ...


class View(Protocol):
    def positions(self) -> Sequence[Position]: ...
    def quote(self, instrument_id: str) -> Quote | None: ...


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...


class Orders(Protocol):
    """The strategy's items and the signer's receipts, as the broker that signs reads them."""

    def states(self) -> Mapping[str, ItemState]: ...
    def read(self) -> bool: ...
    def history(self, limit: int, kind: str | None = None) -> list[Written]: ...
    def replacing(self, parent: str) -> list[Written]: ...
    def cancel_all(self) -> None: ...


@dataclass
class _Working:
    # The close as first sent; `item` is what stands for it now (its chain's last item).
    first: str
    item: str
    instrument: Instrument
    # Whether it buys a short back; otherwise it sells a long.
    short: bool
    price: Decimal
    # What this item asks for; a reprice asks for what is left of it.
    size: Decimal
    sent_at: datetime


class ForcedClose:
    """Closes every position the venue shows, one order at a time, until none is left."""

    def __init__(self, view: View, router: Router, orders: Orders, events: Events) -> None:
        self._view = view
        self._router = router
        self._orders = orders
        self._events = events
        self.reason: str | None = None
        self._working: _Working | None = None
        self._ended_at: datetime | None = None
        self._said: dict[str, datetime] = {}

    @property
    def active(self) -> bool:
        return self.reason is not None

    def start(self, reason: str, now: datetime) -> None:
        """One close runs at a time: a call while one is active does nothing.

        Each close is an ordinary item: the human approves it at the signer like any other. A
        close never gives up: a refused one is tried again after `SETTLE`, and said again only
        every `REMIND_EVERY`.
        """
        if self.active:
            return
        self.reason = reason
        self._say("start", f"forced close: {reason}", now)
        # What the strategy has working must not add to what is being closed.
        self._orders.cancel_all()
        self.tick(now)

    def tick(self, now: datetime) -> None:
        if self.reason is None:
            return
        if self._working is not None:
            # A reprice the signer finished with unsent leaves the close it replaced standing.
            first = Written(self._working.first, None, {})
            self._working.item = chain(self._orders, first)[-1].id
            state = self._orders.states().get(self._working.item)
            if state is None or state.status not in FINAL:
                if state is not None and state.status in AT_VENUE:
                    self._reprice_if_moved(now)
                return
            self._working, self._ended_at = None, now
        if self._ended_at is not None and now - self._ended_at < SETTLE:
            return
        held = [p for p in self._view.positions() if p.size != 0]
        if not held:
            self._events.alert(f"forced close done: {self.reason}")
            self.reason, self._ended_at, self._said = None, None, {}
            return
        position = held[0]
        price = self._price(position)
        if price is None:
            return
        if closes_working(self._orders):
            # A close still working (one just canceled, until the signer confirms) may fill.
            return
        # What the venue holds: the signer holds each close to it too.
        size = abs(position.size)
        intent = self._intent(position, size, price)
        routed = self._router.submit(intent, now)
        if isinstance(routed, Rejection):
            self._say(
                f"refused {routed.rule}",
                f"forced close refused, will retry: {routed.rule}: {routed.detail}",
                now,
            )
            self._ended_at = now
            return
        if routed.dry_run:
            # Nothing reached the signer, so no receipt will ever end it: say what it would have
            # closed and end here, or the strategy's orders stay refused for good.
            self._events.alert(
                f"forced close done (dry run, nothing placed): {self.reason}; would have "
                f"closed {position.size} {position.instrument.instrument_id} at {price}"
            )
            self.reason, self._ended_at, self._said = None, None, {}
            return
        self._working = _Working(
            routed.order_id,
            routed.order_id,
            position.instrument,
            position.size < 0,
            price,
            size,
            now,
        )

    def _say(self, key: str, text: str, now: datetime) -> None:
        """Once, then again only every `REMIND_EVERY` while the same thing goes on."""
        said = self._said.get(key)
        if said is not None and now - said < REMIND_EVERY:
            return
        self._said[key] = now
        self._events.alert(text if said is None else f"still: {text}")

    def _reprice_if_moved(self, now: datetime) -> None:
        working = self._working
        assert working is not None
        if now - working.sent_at < REPRICE_EVERY:
            return
        held = next((p for p in self._view.positions() if p.instrument == working.instrument), None)
        # Only while the venue still holds the side this close reduces.
        if held is None or held.size == 0 or (held.size < 0) != working.short:
            return
        price = self._price(held)
        if price is None or price == working.price:
            return
        state = self._orders.states().get(working.item)
        left = working.size - (Decimal(state.filled) if state is not None else Decimal(0))
        size = min(left, abs(held.size))
        if size <= 0:
            return
        intent = self._intent(held, size, price)
        routed = self._router.reprice(working.item, intent, now)
        if isinstance(routed, Rejection):
            self._say(
                f"reprice refused {routed.rule}",
                f"forced close reprice refused: {routed.rule}: {routed.detail}",
                now,
            )
            working.sent_at = now
            return
        self._working = _Working(
            working.first, routed.order_id, working.instrument, working.short, price, size, now
        )

    def _price(self, position: Position) -> Decimal | None:
        """The price that takes the other side: the ask to buy a short back, the bid to sell
        a long; the mark when nobody quotes that side; None without either. The human sees
        the price when approving each close."""
        quote = self._view.quote(position.instrument.instrument_id)
        if quote is None:
            return None
        book = quote.ask if position.size < 0 else quote.bid
        price = book if book is not None and book > 0 else quote.mark
        if price is None or price <= 0:
            return None
        return max(price, position.instrument.price_tick)

    def _intent(self, position: Position, size: Decimal, price: Decimal) -> OrderIntent:
        rid = f"{OWN_PREFIX}close-{new_request_id()}"
        intent = Intent.BUY_CLOSE if position.size < 0 else Intent.SELL_CLOSE
        return OrderIntent(
            f"{OWN_PREFIX}close", intent, position.instrument, size, price, request_id=rid
        )


def closes_working(orders: Orders) -> bool:
    """Whether a close of the strategy's, or a reprice of one, is still able to fill."""
    states = orders.states()
    for close in orders.history(BOOK_ITEMS, "close"):
        last = chain(orders, close)[-1].id
        state = states.get(last)
        if state is None or state.status not in FINAL:
            return True
    return False


class Guard:
    """Fills, the pause and the close-all facility, from this process's reads."""

    def __init__(
        self,
        view: View,
        router: Router,
        orders: Orders,
        store: Store,
        events: Events,
    ) -> None:
        self.forced = ForcedClose(view, router, orders, events)
        self._orders = orders
        self._store = store
        self._events = events
        # Set by the strategy's pause command (`sunshine`); refuses the strategy's opens.
        self.paused = False
        # Asked by the strategy's close command on the socket's thread; started on this one.
        self.close_asked = False
        # Whether the main database holds the close-all as running (`Beside` clears it).
        self.close_stored = False
        # Cumulative fill and notional of each item, as the receipts last said.
        self._fills: dict[str, tuple[Decimal, Decimal]] | None = None
        self._described: dict[str, tuple[str, str]] = {}

    def round(self, now: datetime) -> None:
        """One pass; each part is isolated, so a failing read never stops the others."""
        for part in (self._close_if_asked, self._announce_fills, self.forced.tick):
            try:
                part(now)
            except Exception:
                log.exception(f"warden: {part.__name__} failed")

    def _close_if_asked(self, now: datetime) -> None:
        if self.close_asked:
            self.close_asked = False
            self.forced.start("the strategy's close command", now)

    def _announce_fills(self, now: datetime) -> None:
        """Each new fill the receipts show, recorded and reported once.

        What was filled before this process started is taken as known, not announced again:
        that is the first read of the receipts, not an empty answer before any read succeeded.
        """
        if not self._orders.read():
            return
        states = self._orders.states()
        seen = self._fills
        self._fills = {}
        for item, state in states.items():
            filled = Decimal(state.filled)
            notional = filled * Decimal(state.avg_price) if state.avg_price else Decimal(0)
            self._fills[item] = (filled, notional)
            before = (
                (Decimal(0), Decimal(0))
                if seen is None
                else seen.get(item, (Decimal(0), Decimal(0)))
            )
            if seen is None or filled <= before[0]:
                continue
            described = self._describe(item)
            if described is None:
                continue
            instrument, side = described
            contracts = filled - before[0]
            fill = FillRecord(
                order_id=item,
                instrument_id=instrument,
                side=side.upper(),
                contracts=contracts,
                # The receipt holds the average over every fill; this fill's own price is
                # what its contracts added to the total.
                price=(notional - before[1]) / contracts,
                fee=None,
                ts=now,
            )
            self._store.record_fill(fill)
            self._events.fill(fill)

    def _describe(self, item: str) -> tuple[str, str] | None:
        """The instrument and side of one of the strategy's items, from the item store."""
        if item not in self._described:
            parents: dict[str, str] = {}
            for written in self._orders.history(BOOK_ITEMS):
                order = written.action.get("order")
                if order is not None:
                    self._described[written.id] = (order["instrument"], order["side"])
                elif written.action["kind"] == "reprice":
                    parents[written.id] = written.action["parent"]
            for child, parent in parents.items():
                root = parent
                while root in parents:
                    root = parents[root]
                if root in self._described:
                    self._described[child] = self._described[root]
        return self._described.get(item)

    def blocked(self, kind: str) -> str | None:
        """Why the strategy's own order of this kind is refused now, if it is.

        While the close-all facility runs, everything but a cancel; while the strategy's
        pause command holds, opens.
        """
        if kind == "cancel":
            return None
        if self.forced.reason is not None:
            return f"the warden is closing the position ({self.forced.reason})"
        if kind == "open" and self.paused:
            return "this strategy's opens are paused"
        return None
