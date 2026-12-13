"""The risk layer of a strategy that is not ours, run by its trusted process.

Every warden and remote host runs one, the same for every strategy: the continuous monitor
(`RiskMonitor`), the trading state it can only tighten (ACTIVE -> REDUCING -> HALTED), and a
forced close when the monitor calls for one. All of it from this process's own reads of the
venue (`RestRiskView`, the strategy's read-only key) and of the signer's receipts; nothing
the strategy's code says counts.

A forced close is this process's own order, through the strategy's `OrderRouter` like any
other: one buy at a time for each short the venue shows, at the ask, never above the gate's
ceiling over mark. Each is an ordinary close at the signer, approved by the human one by
one. While one runs, the desk takes no order of the strategy's but a cancel.

It does not hold the venue's positions against the strategy's own orders: a strategy keeps its
own book, and the subaccount is its alone.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import ROUND_FLOOR, Decimal
from typing import Protocol

from arb.core.ports import Events, FillRecord, Store, TradingState
from arb.core.types import (
    Intent,
    OptionContract,
    OptionQuote,
    OrderIntent,
    Position,
    new_request_id,
)
from arb.hosted.desk import OWN_PREFIX
from arb.items.client import FINAL, ItemState, Written
from arb.risk.gate import Rejection
from arb.risk.limits import RiskLimits
from arb.risk.monitor import RiskMonitor
from arb.risk.router import Routed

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


class View(Protocol):
    def positions(self) -> Sequence[Position]: ...
    def contract(self, instrument_id: str) -> OptionContract | None: ...
    def quote(self, instrument_id: str) -> OptionQuote | None: ...
    def equity(self) -> Decimal | None: ...
    def margin_ratio(self) -> Decimal | None: ...
    def unrealized_pnl(self) -> Decimal | None: ...


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...


class Orders(Protocol):
    """The strategy's items and the signer's receipts, as the broker that signs reads them."""

    def states(self) -> Mapping[str, ItemState]: ...
    def history(self, limit: int, kind: str | None = None) -> list[Written]: ...
    def replacing(self, parent: str) -> list[Written]: ...
    def cancel_all(self) -> None: ...
    def set_trading_state(self, state: TradingState) -> None: ...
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

    def __init__(
        self,
        limits: RiskLimits,
        view: View,
        router: Router,
        orders: Orders,
        events: Events,
    ) -> None:
        self._limits = limits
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
        """The ask, never above the gate's ceiling over mark; None without a mark."""
        quote = self._view.quote(contract.instrument_id)
        if quote is None or quote.mark is None or quote.mark <= 0:
            return None
        mark = quote.mark
        tick = contract.price_tick
        ceiling = mark * (1 + self._limits.max_buy_premium_to_mark)
        ceiling = (ceiling / tick).to_integral_value(rounding=ROUND_FLOOR) * tick
        price = ceiling if quote.ask is None else min(quote.ask, ceiling)
        return max(price, tick)

    def _intent(self, contract: OptionContract, contracts: Decimal, price: Decimal) -> OrderIntent:
        rid = f"{OWN_PREFIX}close-{new_request_id()}"
        return OrderIntent(
            f"{OWN_PREFIX}close", Intent.BUY_CLOSE, contract, contracts, price, True, rid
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


class Guard:
    """The monitor's schedule in a trusted process: sample, and close when it calls for it."""

    def __init__(
        self,
        limits: RiskLimits,
        view: View,
        router: Router,
        orders: Orders,
        store: Store,
        events: Events,
        sample_every: timedelta,
    ) -> None:
        self.forced = ForcedClose(limits, view, router, orders, events)
        self.monitor = RiskMonitor(limits, view, store, orders, events, self.forced.start)  # type: ignore[arg-type]
        self._view = view
        self._orders = orders
        self._sample_every = sample_every
        self._store = store
        self._events = events
        self._sampled_at: datetime | None = None
        self._state = TradingState.ACTIVE
        # Set from the main database by an operator; refuses the strategy's opens.
        self.paused = False
        # Cumulative fill and notional of each item, as the receipts last said.
        self._fills: dict[str, tuple[Decimal, Decimal]] | None = None
        self._described: dict[str, tuple[str, str]] = {}

    def start(self) -> TradingState:
        """The persisted state, applied before anything can trade."""
        self._state = self.monitor.restore()
        return self._state

    def round(self, now: datetime) -> None:
        """One pass; each part is isolated, so a failing read never stops the others."""
        for part in (
            self._follow_state,
            self._announce_fills,
            self._sample,
            self.forced.tick,
        ):
            try:
                part(now)
            except Exception:
                log.exception(f"risk layer: {part.__name__} failed")

    def _follow_state(self, now: datetime) -> None:
        """A halt written by an operator or the supervisor pulls the working orders too."""
        state = self._store.get_trading_state()[0]
        if state is TradingState.HALTED and self._state is not TradingState.HALTED:
            self._orders.cancel_all()
            self._orders.set_trading_state(state)
        self._state = state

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

    def _sample(self, now: datetime) -> None:
        if self._sampled_at is not None and now - self._sampled_at < self._sample_every:
            return
        self._sampled_at = now
        self.monitor.sample(now)

    def halted(self) -> bool:
        """Whether the strategy is HALTED: its code is stopped until a human resumes it."""
        return self._state is TradingState.HALTED

    def blocked(self, kind: str) -> str | None:
        """Why the strategy's own order of this kind is refused now, if it is.

        While the warden's forced close runs, everything but a cancel; while an operator has
        paused the strategy, opens.
        """
        if kind == "cancel":
            return None
        if self.forced.reason is not None:
            return f"the warden is closing the position ({self.forced.reason})"
        if kind == "open" and self.paused:
            return "an operator paused this strategy's opens"
        return None
