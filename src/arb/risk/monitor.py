from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from decimal import Decimal

from arb.core.ports import Broker, EquitySnapshot, Events, RiskView, Store, TradingState
from arb.core.types import Position
from arb.risk.limits import RiskLimits


class RiskMonitor:
    """Continuous checks. It can only tighten the trading state; a human loosens it."""

    def __init__(
        self, limits: RiskLimits, view: RiskView, store: Store, broker: Broker, events: Events
    ) -> None:
        self._limits = limits
        self._view = view
        self._store = store
        self._broker = broker
        self._events = events
        self._margin_alerted = False

    def restore(self) -> TradingState:
        """Re-apply the persisted state at startup so a restart never resumes trading."""
        state, _ = self._store.get_trading_state()
        self._broker.set_trading_state(state)
        return state

    def halt(self, state: TradingState, reason: str, now: datetime) -> None:
        current, _ = self._store.get_trading_state()
        order = [TradingState.ACTIVE, TradingState.REDUCING, TradingState.HALTED]
        if order.index(state) <= order.index(current):
            return
        self._store.set_trading_state(state, reason)
        self._store.record_risk_event(now, "trading_state", reason, state.value)
        self._broker.set_trading_state(state)
        if state is TradingState.HALTED:
            self._broker.cancel_all()
        self._events.state_change(current, state, reason)

    def sample(self, now: datetime) -> None:
        equity = self._view.equity()
        margin_ratio = self._view.margin_ratio()
        if equity is None:
            return
        self._store.record_equity(EquitySnapshot(now, equity, None, margin_ratio))
        self._check_margin(margin_ratio, now)
        self._check_daily_loss(equity, now)

    def _check_margin(self, margin_ratio: Decimal | None, now: datetime) -> None:
        if margin_ratio is None:
            return
        halt_at = self._limits.margin_ratio_halt
        alert_at = self._limits.margin_ratio_alert
        if halt_at is not None and margin_ratio < halt_at:
            self.halt(TradingState.REDUCING, f"margin ratio {margin_ratio} < {halt_at}", now)
            return
        if alert_at is not None and margin_ratio < alert_at:
            if not self._margin_alerted:
                self._margin_alerted = True
                self._events.alert(f"margin ratio {margin_ratio} below alert line {alert_at}")
            return
        self._margin_alerted = False

    def _check_daily_loss(self, equity: Decimal, now: datetime) -> None:
        limit = self._limits.max_daily_loss_ratio
        if limit is None:
            return
        opening = self._store.day_open_equity(now.astimezone(UTC).date())
        if opening is None or opening <= 0:
            return
        loss = (opening - equity) / opening
        if loss > limit:
            self.halt(TradingState.HALTED, f"daily loss {loss:.4f} > {limit}", now)

    def reconcile(
        self, venue: Sequence[Position], local: Sequence[Position], now: datetime
    ) -> bool:
        def book(positions: Sequence[Position]) -> dict[str, Decimal]:
            return {p.contract.instrument_id: p.contracts for p in positions if p.contracts != 0}

        venue_book, local_book = book(venue), book(local)
        if venue_book == local_book:
            return True
        self.halt(
            TradingState.HALTED,
            f"reconciliation mismatch: venue={venue_book} local={local_book}",
            now,
        )
        return False
