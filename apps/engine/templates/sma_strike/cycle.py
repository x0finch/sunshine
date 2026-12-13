"""Runs the once-a-day decision and drives it to completion; framework-free.

The strategy calls `on_start`, `on_clock` on a short timer and the order event methods.
Every date is decided at most once, kept in the strategy's memory.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from enum import StrEnum
from typing import Protocol

from chaser import Action as ChaserAction
from chaser import Alert, Cancel, Chaser, ChaserParams, Finished, Intent, Submit
from rule import Action, DailyPrice, Decision, OptionQuote, Params, Position, decide

NOT_READY_ALERT_AFTER = timedelta(minutes=5)


@dataclass(frozen=True, slots=True)
class DecisionRecord:
    day: date
    done: bool
    action: str
    reason: str
    index_price: Decimal | None = None
    moving_average: Decimal | None = None
    target: str | None = None
    instrument_id: str | None = None
    delta: Decimal | None = None
    contracts: Decimal = Decimal(0)
    filled: Decimal = Decimal(0)


class Refused(Exception):
    """An order that could not be handed on; the reason is its text."""


class Host(Protocol):
    """What the cycle reads, where its orders go and where it keeps its decisions."""

    def history(self) -> list[DailyPrice]: ...
    def position(self) -> Position | None: ...
    def quotes(self) -> list[OptionQuote]: ...
    def quote(self, instrument_id: str) -> OptionQuote | None: ...
    def equity(self) -> Decimal | None: ...
    def submit(self, order: Submit, now: datetime) -> str:
        """The order's id; raises Refused."""
        ...

    def cancel(self, order_id: str) -> None: ...
    def get_decision(self, day: date) -> DecisionRecord | None: ...
    def save_decision(self, record: DecisionRecord) -> None: ...
    def alert(self, message: str) -> None: ...
    def decided(self, record: DecisionRecord, position: Position | None) -> None: ...


class Phase(StrEnum):
    IDLE = "IDLE"
    PENDING = "PENDING"
    AWAIT_SETTLEMENT = "AWAIT_SETTLEMENT"
    CLOSING = "CLOSING"
    AWAIT_FLAT = "AWAIT_FLAT"
    OPENING = "OPENING"


class DailyCycle:
    def __init__(
        self,
        params: Params,
        chaser_params: ChaserParams,
        host: Host,
        check_time: time,
        catchup: timedelta,
        reread: Callable[[bool], None],
    ) -> None:
        self._params = params
        self._chaser_params = chaser_params
        self._host = host
        self._check_time = check_time
        self._catchup = catchup
        # Asks the host to read its positions again before a decision (True) or while it
        # waits for one to go (False): what it holds may have changed without its orders.
        self._reread = reread
        self.phase = Phase.IDLE
        self._day: date | None = None
        self._chaser: Chaser | None = None
        self._not_ready_alerted = False
        self._decision: Decision | None = None

    def _due(self, day: date) -> datetime:
        return datetime.combine(day, self._check_time, tzinfo=UTC)

    def on_clock(self, now: datetime) -> None:
        if self.phase is Phase.IDLE:
            self._maybe_begin(now)
        if self.phase is Phase.PENDING:
            self._evaluate(now)
        elif self.phase in (Phase.AWAIT_SETTLEMENT, Phase.AWAIT_FLAT):
            self._reread(False)
            if self._host.position() is None:
                self.phase = Phase.PENDING
                self._evaluate(now)
        elif self.phase in (Phase.CLOSING, Phase.OPENING):
            self._tick_chaser(now)

    on_start = on_clock

    def _maybe_begin(self, now: datetime) -> None:
        day = now.astimezone(UTC).date()
        if now < self._due(day):
            return
        record = self._host.get_decision(day)
        if record is not None and record.done:
            return
        if now - self._due(day) > self._catchup:
            self._complete(
                Decision(day, Action.SKIP, "missed the catch-up window", alert=True), Decimal(0)
            )
            return
        self._day = day
        self._not_ready_alerted = False
        self.phase = Phase.PENDING

    def _evaluate(self, now: datetime) -> None:
        assert self._day is not None
        day = self._day
        equity = self._host.equity()
        quotes = self._host.quotes()
        history = self._host.history()
        if equity is None or not quotes or not any(p.day == day for p in history):
            waited = now - self._due(day)
            if waited > self._catchup:
                self._complete(
                    Decision(day, Action.SKIP, "market data never became ready", alert=True),
                    Decimal(0),
                )
            elif waited > NOT_READY_ALERT_AFTER and not self._not_ready_alerted:
                self._not_ready_alerted = True
                self._host.alert("daily decision is waiting for market data")
            return

        self._reread(True)
        decision = decide(day, history, self._host.position(), quotes, equity, self._params)
        self._decision = decision
        if decision.action in (Action.HOLD, Action.SKIP):
            self._complete(decision, Decimal(0))
        elif decision.action is Action.AWAIT_SETTLEMENT:
            self._save(decision, done=False, filled=Decimal(0))
            self.phase = Phase.AWAIT_SETTLEMENT
        else:
            self._begin_order(decision, now)

    def _begin_order(self, decision: Decision, now: datetime) -> None:
        assert decision.contract is not None
        closing = decision.action is Action.CLOSE
        self._save(decision, done=False, filled=Decimal(0))
        self._chaser = Chaser(
            Intent.BUY_CLOSE if closing else Intent.SELL_OPEN,
            decision.contract,
            decision.contracts,
            self._chaser_params,
            now,
        )
        self.phase = Phase.CLOSING if closing else Phase.OPENING
        self._tick_chaser(now)

    def _tick_chaser(self, now: datetime) -> None:
        chaser = self._chaser
        if chaser is None:
            return
        quote = self._host.quote(chaser.contract.instrument_id)
        if quote is None:
            self._perform(chaser.on_tick(now, None, None, None), now)
        else:
            self._perform(chaser.on_tick(now, quote.bid, quote.ask, quote.mark), now)

    def _perform(self, actions: list[ChaserAction], now: datetime) -> None:
        chaser = self._chaser
        assert chaser is not None
        queue = list(actions)
        while queue:
            action = queue.pop(0)
            if isinstance(action, Alert):
                self._host.alert(action.message)
            elif isinstance(action, Cancel):
                self._host.cancel(action.order_id)
            elif isinstance(action, Submit):
                try:
                    chaser.on_submitted(self._host.submit(action, now))
                except Refused as refused:
                    queue.extend(chaser.on_rejected(now, str(refused)))
            elif isinstance(action, Finished):
                self._on_finished(action)
                return

    def _on_finished(self, finished: Finished) -> None:
        chaser = self._chaser
        assert chaser is not None and self._decision is not None
        self._chaser = None
        if chaser.intent is Intent.BUY_CLOSE and finished.completed:
            # The new side opens only after the venue confirms the account is flat.
            self.phase = Phase.AWAIT_FLAT
            return
        decision = self._decision
        if not finished.completed:
            decision = replace(decision, reason=f"{decision.reason}; {finished.reason}")
        self._complete(decision, finished.filled)

    def _complete(self, decision: Decision, filled: Decimal) -> None:
        record = self._save(decision, done=True, filled=filled)
        self.phase = Phase.IDLE
        self._day = None
        self._decision = None
        if decision.alert:
            self._host.alert(f"{decision.day}: {decision.reason}")
        self._host.decided(record, self._host.position())

    def _save(self, decision: Decision, done: bool, filled: Decimal) -> DecisionRecord:
        signal = decision.signal
        record = DecisionRecord(
            day=decision.day,
            done=done,
            action=decision.action.value,
            reason=decision.reason,
            index_price=signal.price if signal else None,
            moving_average=signal.moving_average if signal else None,
            target=signal.target.name if signal else None,
            instrument_id=decision.contract.instrument_id if decision.contract else None,
            delta=decision.delta,
            contracts=decision.contracts,
            filled=filled,
        )
        self._host.save_decision(record)
        return record

    def on_order_filled(self, order_id: str, contracts: Decimal, now: datetime) -> None:
        if self._chaser is not None:
            self._perform(self._chaser.on_fill(order_id, contracts, now), now)

    def on_order_placed(self, order_id: str, now: datetime) -> None:
        if self._chaser is not None:
            self._chaser.on_placed(order_id, now)

    def on_order_canceled(self, order_id: str, now: datetime) -> None:
        if self._chaser is not None:
            self._perform(self._chaser.on_canceled(order_id, now), now)
            if self._chaser is not None:
                self._tick_chaser(now)

    def on_order_rejected(self, reason: str, now: datetime) -> None:
        if self._chaser is not None:
            self._perform(self._chaser.on_rejected(now, reason), now)

    def on_cancel_rejected(self, order_id: str) -> None:
        if self._chaser is not None:
            self._chaser.on_cancel_rejected(order_id)

    @property
    def working_contract(self) -> str | None:
        """The contract an order is being worked on, if any."""
        return self._chaser.contract.instrument_id if self._chaser is not None else None

    def on_stop(self) -> None:
        """Leaves positions alone; the strategy's working orders are its node's to cancel."""
        self._chaser = None
