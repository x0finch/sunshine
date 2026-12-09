from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal

from arb.core.types import Intent, OptionContract, OrderIntent


@dataclass(frozen=True, slots=True)
class ChaserParams:
    step_secs: int
    open_timeout_secs: int
    # Share of the bid-ask spread given up per step.
    step_spread_fraction: Decimal
    close_cap_mark_ratio: Decimal


@dataclass(frozen=True, slots=True)
class Submit:
    intent: OrderIntent


@dataclass(frozen=True, slots=True)
class Cancel:
    order_id: str


@dataclass(frozen=True, slots=True)
class Alert:
    message: str


@dataclass(frozen=True, slots=True)
class Finished:
    filled: Decimal
    completed: bool
    reason: str


ChaserAction = Submit | Cancel | Alert | Finished


def _round_to_tick(price: Decimal, tick: Decimal, rounding: str) -> Decimal:
    return (price / tick).to_integral_value(rounding=rounding) * tick


class Chaser:
    """Walks one limit order from mid to the touch, one live order at a time.

    Pure state machine: the caller feeds clock ticks and order events and performs the
    returned actions. A reprice is cancel-then-resubmit, and the resubmit waits for the
    cancel to confirm, so two orders are never live together.

    With `placement_reported`, a submitted order may wait (for a human's approval) before it
    reaches the venue, and the caller says when it does (`on_placed`). Steps then count only
    the time an order is at the venue, and the time spent waiting is not counted against the
    open's timeout: a wait for approval uses up none of the chaser's patience.
    """

    def __init__(
        self,
        cycle_id: str,
        intent: Intent,
        contract: OptionContract,
        contracts: Decimal,
        params: ChaserParams,
        started_at: datetime,
        emergency: bool = False,
        placement_reported: bool = False,
    ) -> None:
        self.cycle_id = cycle_id
        self.intent = intent
        self.contract = contract
        self.total = contracts
        self.emergency = emergency
        self.filled = Decimal(0)
        self.finished = False
        self._params = params
        self._started_at = started_at
        self._order_id: str | None = None
        self._order_remaining = Decimal(0)
        self._order_price: Decimal | None = None
        self._awaiting_ack = False
        self._pending_cancel = False
        self._priced_step = -1
        self._retry_step = 0
        self._abandoning = False
        self._timeout_alerted = False
        self._cap_alerted = False
        self._placement_reported = placement_reported
        # Submitted and not yet at the venue, since; and how long such waits took before.
        self._waiting_since: datetime | None = None
        self._waited = timedelta(0)
        # An order of this chaser at the venue, since; and how long before.
        self._venue_since: datetime | None = None
        self._at_venue = timedelta(0)

    @property
    def remaining(self) -> Decimal:
        return self.total - self.filled

    def _step(self, now: datetime) -> int:
        if not self._placement_reported:
            return int((now - self._started_at).total_seconds() // self._params.step_secs)
        venue = self._at_venue + (now - self._venue_since if self._venue_since else timedelta(0))
        return int(venue.total_seconds() // self._params.step_secs)

    def _elapsed(self, now: datetime) -> float:
        """Seconds since the start, less the time spent waiting to reach the venue."""
        waiting = now - self._waiting_since if self._waiting_since else timedelta(0)
        return (now - self._started_at - self._waited - waiting).total_seconds()

    def _wait_begins(self, now: datetime) -> None:
        if self._placement_reported and self._waiting_since is None:
            self._venue_ends(now)
            self._waiting_since = now

    def _wait_ends(self, now: datetime) -> None:
        if self._waiting_since is not None:
            self._waited += now - self._waiting_since
            self._waiting_since = None

    def _venue_ends(self, now: datetime) -> None:
        if self._venue_since is not None:
            self._at_venue += now - self._venue_since
            self._venue_since = None

    def _price(self, step: int, bid: Decimal, ask: Decimal, mark: Decimal | None) -> Decimal:
        mid = (bid + ask) / 2
        concession = (ask - bid) * self._params.step_spread_fraction * step
        tick = self.contract.price_tick
        if self.intent is Intent.SELL_OPEN:
            return max(_round_to_tick(mid - concession, tick, ROUND_CEILING), bid)
        price = min(_round_to_tick(mid + concession, tick, ROUND_FLOOR), ask)
        if mark is not None:
            cap = _round_to_tick(mark * self._params.close_cap_mark_ratio, tick, ROUND_FLOOR)
            price = min(price, cap)
        return max(price, tick)

    def _finish(self, completed: bool, reason: str) -> Finished:
        self.finished = True
        return Finished(filled=self.filled, completed=completed, reason=reason)

    def on_tick(
        self, now: datetime, bid: Decimal | None, ask: Decimal | None, mark: Decimal | None
    ) -> list[ChaserAction]:
        if self.finished:
            return []
        actions: list[ChaserAction] = []
        if self.remaining <= 0:
            return [self._finish(True, "filled")]

        timed_out = self._elapsed(now) >= self._params.open_timeout_secs
        if timed_out and not self._timeout_alerted:
            self._timeout_alerted = True
            actions.append(
                Alert(f"{self.intent.value} {self.contract.instrument_id} not filled in time")
            )

        if timed_out and self.intent is Intent.SELL_OPEN:
            self._abandoning = True
            if self._order_id is not None and not self._pending_cancel:
                self._pending_cancel = True
                actions.append(Cancel(self._order_id))
            elif self._order_id is None and not self._awaiting_ack:
                actions.append(self._finish(False, "open timed out"))
            return actions

        if self._awaiting_ack or self._pending_cancel:
            return actions
        if bid is None or ask is None or bid <= 0 or ask < bid:
            return actions

        step = self._step(now)
        price = self._price(step, bid, ask, mark)
        if (
            self.intent is Intent.BUY_CLOSE
            and mark is not None
            and price < ask
            and price < (bid + ask) / 2 + (ask - bid) * self._params.step_spread_fraction * step
            and not self._cap_alerted
        ):
            self._cap_alerted = True
            actions.append(Alert(f"close of {self.contract.instrument_id} capped below ask"))

        if self._order_id is None:
            if step < self._retry_step:
                return actions
            self._awaiting_ack = True
            self._priced_step = step
            self._order_price = price
            self._wait_begins(now)
            actions.append(
                Submit(
                    OrderIntent(
                        self.cycle_id,
                        self.intent,
                        self.contract,
                        self.remaining,
                        price,
                        self.emergency,
                    )
                )
            )
            return actions

        if step > self._priced_step:
            self._priced_step = step
            if price != self._order_price:
                self._pending_cancel = True
                actions.append(Cancel(self._order_id))
        return actions

    def on_submitted(self, order_id: str) -> None:
        self._awaiting_ack = False
        self._order_id = order_id
        self._order_remaining = self.remaining

    def on_placed(self, order_id: str, now: datetime) -> None:
        """The order reached the venue at the price it was submitted at; steps count again."""
        if order_id != self._order_id or self._waiting_since is None:
            return
        self._wait_ends(now)
        self._venue_since = now

    def on_rejected(self, now: datetime, reason: str) -> list[ChaserAction]:
        """A submit refused by the risk gate or the venue."""
        self._awaiting_ack = False
        self._order_id = None
        self._wait_ends(now)
        if self.intent is Intent.SELL_OPEN:
            return [self._finish(False, f"rejected: {reason}")]
        # A close must not be given up; try again on the next step. The gate's daily
        # order cap bounds how often this can repeat.
        self._retry_step = self._step(now) + 1
        return [Alert(f"close order rejected, will retry: {reason}")]

    def on_fill(
        self, order_id: str, contracts: Decimal, now: datetime | None = None
    ) -> list[ChaserAction]:
        if order_id != self._order_id:
            return []
        if now is not None:
            # A fill says the order reached the venue, whether or not that was reported yet.
            self.on_placed(order_id, now)
        self.filled += contracts
        self._order_remaining -= contracts
        if self._order_remaining <= 0:
            self._order_id = None
            self._pending_cancel = False
            if now is not None:
                self._wait_ends(now)
                self._venue_ends(now)
        if self.remaining <= 0:
            return [self._finish(True, "filled")]
        return []

    def on_canceled(self, order_id: str, now: datetime | None = None) -> list[ChaserAction]:
        if order_id != self._order_id:
            return []
        self._order_id = None
        self._pending_cancel = False
        if now is not None:
            self._wait_ends(now)
            self._venue_ends(now)
        if self._abandoning:
            return [self._finish(False, "open timed out")]
        return []

    def on_cancel_rejected(self, order_id: str) -> None:
        # Usually means the order filled first; the fill event settles the state.
        if order_id == self._order_id:
            self._pending_cancel = False
