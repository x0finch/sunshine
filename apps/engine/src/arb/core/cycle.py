from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from enum import StrEnum
from typing import Protocol

from arb.core.chaser import Alert, Cancel, Chaser, ChaserAction, ChaserParams, Finished, Submit
from arb.core.decision import Action, Decision, StrategyParams, decide
from arb.core.ports import DecisionRecord, MarketView
from arb.core.types import Intent, OrderIntent, Position
from arb.risk.gate import Rejection
from arb.risk.router import Routed


class Orders(Protocol):
    """Where the cycle's orders go: the `OrderRouter`, or a hosted node's own orders."""

    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def cancel(self, order_id: str, request_id: str | None = None) -> None: ...
    def cancel_all(self) -> None: ...


class Decisions(Protocol):
    """Where each day's decision is kept, so a day is decided once."""

    def get_decision(self, day: date) -> DecisionRecord | None: ...
    def save_decision(self, record: DecisionRecord) -> None: ...


class Notices(Protocol):
    def alert(self, message: str) -> None: ...
    def decision(
        self, record: DecisionRecord, position: Position | None, equity: Decimal | None
    ) -> None: ...


class Phase(StrEnum):
    IDLE = "IDLE"
    PENDING = "PENDING"
    AWAIT_SETTLEMENT = "AWAIT_SETTLEMENT"
    CLOSING = "CLOSING"
    AWAIT_FLAT = "AWAIT_FLAT"
    OPENING = "OPENING"


class DailyCycle:
    """Runs the once-a-day decision and drives it to completion.

    Framework-free: the host calls `on_start`, `on_clock` on a short timer and the order
    event methods. Every date is decided at most once, keyed in the store.
    """

    def __init__(
        self,
        params: StrategyParams,
        chaser_params: ChaserParams,
        market: MarketView,
        router: Orders,
        store: Decisions,
        events: Notices,
        check_time: time,
        catchup: timedelta,
        not_ready_alert_after: timedelta = timedelta(minutes=5),
        params_source: Callable[[], StrategyParams] | None = None,
        paused: Callable[[], bool] = lambda: False,
        on_opened: Callable[[], None] = lambda: None,
        placement_reported: bool = False,
        reread: Callable[[bool], None] = lambda deciding: None,
    ) -> None:
        self._params = params
        self._params_source = params_source
        self._paused = paused
        self._on_opened = on_opened
        # The host reports when an order reaches the venue (`on_order_placed`): see Chaser.
        self._placement_reported = placement_reported
        # Asks the host to read its positions again before a decision (True) or while it
        # waits for one to go (False): what it holds may have changed without its orders.
        self._reread = reread
        self._chaser_params = chaser_params
        self._market = market
        self._router = router
        self._store = store
        self._events = events
        self._check_time = check_time
        self._catchup = catchup
        self._not_ready_alert_after = not_ready_alert_after
        self.phase = Phase.IDLE
        self._day: date | None = None
        self._chaser: Chaser | None = None
        self._not_ready_alerted = False
        self._decision: Decision | None = None
        self._emergency = False

    def _due(self, day: date) -> datetime:
        return datetime.combine(day, self._check_time, tzinfo=UTC)

    def on_start(self, now: datetime) -> None:
        self.on_clock(now)

    def on_clock(self, now: datetime) -> None:
        if self.phase is Phase.IDLE:
            self._maybe_begin(now)
        if self.phase is Phase.PENDING:
            self._evaluate(now)
        elif self.phase in (Phase.AWAIT_SETTLEMENT, Phase.AWAIT_FLAT):
            self._reread(False)
            if self._market.position() is None:
                self.phase = Phase.PENDING
                self._evaluate(now)
        elif self.phase in (Phase.CLOSING, Phase.OPENING):
            self._tick_chaser(now)

    def _maybe_begin(self, now: datetime) -> None:
        day = now.astimezone(UTC).date()
        if now < self._due(day):
            return
        record = self._store.get_decision(day)
        if record is not None and record.done:
            return
        if now - self._due(day) > self._catchup:
            self._complete(
                Decision(day, Action.SKIP, "missed the catch-up window", alert=True), Decimal(0)
            )
            return
        self._day = day
        self._not_ready_alerted = False
        if self._params_source is not None:
            # Read once per day: a change made while the decision runs waits for tomorrow.
            self._params = self._params_source()
        self.phase = Phase.PENDING

    def _evaluate(self, now: datetime) -> None:
        assert self._day is not None
        day = self._day
        equity = self._market.equity()
        quotes = self._market.quotes()
        history = self._market.history()
        if equity is None or not quotes or not any(p.day == day for p in history):
            waited = now - self._due(day)
            if waited > self._catchup:
                self._complete(
                    Decision(day, Action.SKIP, "market data never became ready", alert=True),
                    Decimal(0),
                )
            elif waited > self._not_ready_alert_after and not self._not_ready_alerted:
                self._not_ready_alerted = True
                self._events.alert("daily decision is waiting for market data")
            return

        self._reread(True)
        decision = decide(day, history, self._market.position(), quotes, equity, self._params)
        if decision.action is Action.OPEN and self._paused():
            # A pause stops new positions only; holding, closing and settling go on.
            decision = Decision(day, Action.SKIP, "opening paused by operator", decision.signal)
        self._decision = decision
        if decision.action in (Action.HOLD, Action.SKIP):
            self._complete(decision, Decimal(0))
        elif decision.action is Action.AWAIT_SETTLEMENT:
            self._save(decision, done=False, filled=Decimal(0))
            self.phase = Phase.AWAIT_SETTLEMENT
        else:
            self._begin_order(decision, now)

    def emergency_close(self, now: datetime, reason: str) -> None:
        """Buy back the open position now, outside the daily rule. Never reopens."""
        if self.phase in (Phase.CLOSING, Phase.AWAIT_FLAT):
            return
        position = self._market.position()
        if position is None or position.contracts >= 0:
            return
        if self._chaser is not None:
            # An open that is still working must not add to the position being closed.
            self._router.cancel_all()
        self._emergency = True
        self._chaser = Chaser(
            cycle_id=f"{now.astimezone(UTC).date().isoformat()}-EMERGENCY",
            intent=Intent.BUY_CLOSE,
            contract=position.contract,
            contracts=abs(position.contracts),
            params=self._chaser_params,
            started_at=now,
            emergency=True,
        )
        self.phase = Phase.CLOSING
        self._events.alert(f"emergency close of {position.contract.instrument_id}: {reason}")
        self._tick_chaser(now)

    def _begin_order(self, decision: Decision, now: datetime) -> None:
        assert decision.contract is not None
        closing = decision.action is Action.CLOSE
        intent = Intent.BUY_CLOSE if closing else Intent.SELL_OPEN
        self._save(decision, done=False, filled=Decimal(0))
        self._chaser = Chaser(
            cycle_id=f"{decision.day.isoformat()}-{intent.value}",
            intent=intent,
            contract=decision.contract,
            contracts=decision.contracts,
            params=self._chaser_params,
            started_at=now,
            placement_reported=self._placement_reported,
        )
        self.phase = Phase.CLOSING if closing else Phase.OPENING
        self._tick_chaser(now)

    def _tick_chaser(self, now: datetime) -> None:
        chaser = self._chaser
        if chaser is None:
            return
        quote = self._market.quote(chaser.contract.instrument_id)
        bid = quote.bid if quote else None
        ask = quote.ask if quote else None
        mark = quote.mark if quote else None
        self._perform(chaser.on_tick(now, bid, ask, mark), now)

    def _perform(self, actions: list[ChaserAction], now: datetime) -> None:
        chaser = self._chaser
        assert chaser is not None
        queue = list(actions)
        while queue:
            action = queue.pop(0)
            if isinstance(action, Alert):
                self._events.alert(action.message)
            elif isinstance(action, Cancel):
                self._router.cancel(action.order_id)
            elif isinstance(action, Submit):
                result = self._router.submit(action.intent, now)
                if isinstance(result, Rejection):
                    queue.extend(chaser.on_rejected(now, f"{result.rule}: {result.detail}"))
                elif result.dry_run:
                    # Nothing was sent, so there is nothing to chase.
                    self._chaser = None
                    if self._emergency:
                        self._end_emergency()
                        return
                    assert self._decision is not None
                    self._complete(
                        replace(self._decision, reason=f"dry run: {self._decision.reason}"),
                        Decimal(0),
                    )
                    return
                else:
                    chaser.on_submitted(result.order_id)
            elif isinstance(action, Finished):
                self._on_finished(action)
                return

    def _on_finished(self, finished: Finished) -> None:
        chaser = self._chaser
        assert chaser is not None
        self._chaser = None
        if self._emergency:
            self._events.alert(
                f"emergency close {'done' if finished.completed else 'incomplete'}: "
                f"bought back {finished.filled}"
            )
            self._end_emergency()
            return
        assert self._decision is not None
        if chaser.intent is Intent.BUY_CLOSE and finished.completed:
            # The new side opens only after the venue confirms the account is flat.
            self.phase = Phase.AWAIT_FLAT
            return
        decision = self._decision
        if chaser.intent is Intent.SELL_OPEN and finished.filled > 0:
            self._on_opened()
        if not finished.completed:
            decision = replace(decision, reason=f"{decision.reason}; {finished.reason}")
        self._complete(decision, finished.filled)

    def _end_emergency(self) -> None:
        # The trading state stays tightened, so nothing reopens until a human resumes.
        self._emergency = False
        self._day = None
        self._decision = None
        self.phase = Phase.IDLE

    def _complete(self, decision: Decision, filled: Decimal) -> None:
        record = self._save(decision, done=True, filled=filled)
        self.phase = Phase.IDLE
        self._day = None
        self._decision = None
        if decision.alert:
            self._events.alert(f"{decision.day}: {decision.reason}")
        self._events.decision(record, self._market.position(), self._market.equity())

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
        self._store.save_decision(record)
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

    def on_order_rejected(self, order_id: str, reason: str, now: datetime) -> None:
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
        """Leave positions alone; the host cancels working orders through the broker."""
        self._chaser = None
