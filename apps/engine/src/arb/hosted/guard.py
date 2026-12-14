"""What a strategy's trusted process does around its orders, the same for every strategy.

Every warden and remote host runs one: it reports each new fill the signer's receipts show,
keeps the strategy's opens paused while its pause command says so, and runs the close-all
facility (立刻平仓, `sunshine.close_all`): one buy at a time for each short the venue
shows, at the ask. Each close is an ordinary order the human approves at the signer; while
one runs, the desk takes no order of the strategy's but a cancel.

It judges no risk (#86): every order is approved by a human with a passkey, and what a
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
from arb.items.client import FINAL, ItemState, Written
from arb.orders import (
    Intent,
    OptionContract,
    OptionQuote,
    OrderIntent,
    Position,
    new_request_id,
)
from arb.store.records import EquitySnapshot, FillRecord, Store

log = logging.getLogger(__name__)

# A new close waits this long after the last one ended, so the venue's positions, read
# again after a few seconds (`restview.FRESH_SECS`), include what it filled.
SETTLE = timedelta(seconds=10)
# A close at the venue is repriced to the ask at most this often: each reprice is an item
# the signing machine may hold for a human. One not sent yet is never repriced, so a human
# approving it never has it voided under them.
REPRICE_EVERY = timedelta(seconds=30)
AT_VENUE = frozenset({"sent", "working"})
# A problem the warden cannot fix alone is said once, then again at this pace while it lasts.
REMIND_EVERY = timedelta(minutes=15)
# How many of the strategy's latest items are read for its fills and working closes; an
# option lives weeks, so its orders are among them.
BOOK_ITEMS = 1000


class Events(Protocol):
    def fill(self, fill: FillRecord) -> None: ...
    def alert(self, message: str) -> None: ...


class View(Protocol):
    def positions(self) -> Sequence[Position]: ...
    def equity(self) -> Decimal | None: ...
    def margin_ratio(self) -> Decimal | None: ...
    def contract(self, instrument_id: str) -> OptionContract | None: ...
    def quote(self, instrument_id: str) -> OptionQuote | None: ...


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...


class Orders(Protocol):
    """The strategy's items and the signer's receipts, as the broker that signs reads them."""

    def states(self) -> Mapping[str, ItemState]: ...
    def history(self, limit: int, kind: str | None = None) -> list[Written]: ...
    def replacing(self, parent: str) -> list[Written]: ...
    def cancel_all(self) -> None: ...
    def submit_limit(self, intent: OrderIntent) -> str: ...
    def cancel(self, order_id: str, request_id: str | None = None) -> None: ...


@dataclass
class _Working:
    item: str
    contract: OptionContract
    price: Decimal
    # What this item asks for; a reprice asks for what is left of it.
    contracts: Decimal
    sent_at: datetime


class ForcedClose:
    """Buys back every short of the strategy, one order at a time, until none is left."""

    def __init__(self, view: View, router: Router, orders: Orders, events: Events) -> None:
        self._view = view
        self._router = router
        self._orders = orders
        self._events = events
        self.reason: str | None = None
        self._working: _Working | None = None
        self._ended_at: datetime | None = None
        self._gave_up_at: datetime | None = None
        self._said: dict[str, datetime] = {}

    @property
    def active(self) -> bool:
        return self.reason is not None

    def start(self, reason: str, now: datetime, asked: bool = False) -> None:
        """Called on every sample while the condition holds; one close runs at a time.

        Each close is an ordinary item: the human approves it at the signer like any other.
        A human asking (`asked`) tries again at once even if a close gave up a moment ago,
        and is told again if it gives up.
        """
        if asked and not self.active and self._gave_up_at is not None:
            self._gave_up_at = None
            self._said.pop("give-up", None)
        if self.active:
            return
        if self._gave_up_at is not None and now - self._gave_up_at < REMIND_EVERY:
            # It could not close last time and said so; it tries, and says, again later.
            return
        self._gave_up_at = None
        self.reason = reason
        self._say("start", f"forced close: {reason}", now)
        # What the strategy has working must not add to what is being closed.
        self._orders.cancel_all()
        self.tick(now)

    def tick(self, now: datetime) -> None:
        if self.reason is None:
            return
        if self._working is not None:
            state = self._orders.states().get(self._working.item)
            if state is None or state.status not in FINAL:
                if state is not None and state.status in AT_VENUE:
                    self._reprice_if_moved(now)
                return
            self._working, self._ended_at = None, now
        if self._ended_at is not None and now - self._ended_at < SETTLE:
            return
        shorts = [p for p in self._view.positions() if p.contracts < 0]
        if not shorts:
            self._events.alert(f"forced close done: {self.reason}")
            self.reason, self._ended_at, self._said = None, None, {}
            return
        position = shorts[0]
        price = self._price(position.contract)
        if price is None:
            return
        if closes_working(self._orders):
            # A buy still working (one just canceled, until the signer confirms) may fill.
            return
        # What the venue holds: the signer holds each close to it too.
        contracts = -position.contracts
        intent = self._intent(position.contract, contracts, price)
        routed = self._router.submit(intent, now)
        if isinstance(routed, Rejection):
            self._say(
                f"refused {routed.rule}",
                f"forced close refused, will retry: {routed.rule}: {routed.detail}",
                now,
            )
            self._ended_at = now
            return
        self._working = _Working(routed.order_id, position.contract, price, contracts, now)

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
        price = self._price(working.contract)
        if price is None or price == working.price:
            return
        held = next((p for p in self._view.positions() if p.contract == working.contract), None)
        if held is None or held.contracts >= 0:
            return
        state = self._orders.states().get(working.item)
        left = working.contracts - (Decimal(state.filled) if state is not None else Decimal(0))
        contracts = min(left, -held.contracts)
        if contracts <= 0:
            return
        intent = self._intent(working.contract, contracts, price)
        routed = self._router.reprice(working.item, intent, now)
        if isinstance(routed, Rejection):
            self._say(
                f"reprice refused {routed.rule}",
                f"forced close reprice refused: {routed.rule}: {routed.detail}",
                now,
            )
            working.sent_at = now
            return
        self._working = _Working(routed.order_id, working.contract, price, contracts, now)

    def _price(self, contract: OptionContract) -> Decimal | None:
        """The ask, or the mark when nobody offers; None without either. The human sees the
        price when approving each close."""
        quote = self._view.quote(contract.instrument_id)
        if quote is None:
            return None
        price = quote.ask if quote.ask is not None and quote.ask > 0 else quote.mark
        if price is None or price <= 0:
            return None
        return max(price, contract.price_tick)

    def _intent(self, contract: OptionContract, contracts: Decimal, price: Decimal) -> OrderIntent:
        rid = f"{OWN_PREFIX}close-{new_request_id()}"
        return OrderIntent(
            f"{OWN_PREFIX}close", Intent.BUY_CLOSE, contract, contracts, price, request_id=rid
        )


def _chain(orders: Orders, first: str) -> list[str]:
    """An item and the reprices that replaced it, oldest first."""
    chain = [first]
    while replaced := orders.replacing(chain[-1]):
        chain.append(replaced[-1].id)
    return chain


def closes_working(orders: Orders) -> bool:
    """Whether a close of the strategy's, or a reprice of one, is still able to fill."""
    states = orders.states()
    for close in orders.history(BOOK_ITEMS, "close"):
        last = _chain(orders, close.id)[-1]
        state = states.get(last)
        if state is None or state.status not in FINAL:
            return True
    return False


# How often the account is sampled for the run page's equity curve (equity_snapshots).
SAMPLE_EVERY = timedelta(seconds=60)


class Guard:
    """Fills, equity samples, the pause and the close-all facility, from this process's reads."""

    def __init__(
        self,
        view: View,
        router: Router,
        orders: Orders,
        store: Store,
        events: Events,
        sample_every: timedelta = SAMPLE_EVERY,
    ) -> None:
        self.forced = ForcedClose(view, router, orders, events)
        self._view = view
        self._orders = orders
        self._store = store
        self._events = events
        # Set by the strategy's pause command (`sunshine`); refuses the strategy's opens.
        self.paused = False
        # Asked by the strategy's close command on the socket's thread; started on this one.
        self.close_asked = False
        # Cumulative fill and notional of each item, as the receipts last said.
        self._fills: dict[str, tuple[Decimal, Decimal]] | None = None
        self._described: dict[str, tuple[str, str]] = {}
        self._sample_every = sample_every
        self._sampled_at: datetime | None = None

    def round(self, now: datetime) -> None:
        """One pass; each part is isolated, so a failing read never stops the others."""
        for part in (self._close_if_asked, self._announce_fills, self._sample, self.forced.tick):
            try:
                part(now)
            except Exception:
                log.exception(f"warden: {part.__name__} failed")

    def _sample(self, now: datetime) -> None:
        """The account's equity for the run page's curve; display only, nothing decides on it."""
        if self._sampled_at is not None and now - self._sampled_at < self._sample_every:
            return
        self._sampled_at = now
        equity = self._view.equity()
        if equity is not None:
            self._store.record_equity(EquitySnapshot(now, equity, None, self._view.margin_ratio()))

    def _close_if_asked(self, now: datetime) -> None:
        if self.close_asked:
            self.close_asked = False
            self.forced.start("the strategy's close command", now, asked=True)

    def _announce_fills(self, now: datetime) -> None:
        """Each new fill the receipts show, recorded and reported once.

        What was filled before this process started is taken as known, not announced again.
        """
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
