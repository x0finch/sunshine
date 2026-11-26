from __future__ import annotations

import logging
from datetime import UTC, datetime
from decimal import Decimal

from arb.core.ports import DecisionRecord, FillRecord, TradingState
from arb.core.types import OptionKind, OrderIntent, Position
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox

log = logging.getLogger(__name__)


class EventFanout:
    """Turns domain events into logs, metrics, Telegram messages and heartbeats."""

    def __init__(
        self, metrics: Metrics, outbox: Outbox, decision_heartbeat_url: str | None, label: str
    ) -> None:
        self._metrics = metrics
        self._outbox = outbox
        self._decision_url = decision_heartbeat_url
        self._label = label

    def _say(self, text: str) -> None:
        log.info(text)
        self._outbox.message(f"[{self._label}] {text}")

    def decision(
        self, record: DecisionRecord, position: Position | None, equity: Decimal | None
    ) -> None:
        if record.index_price is not None:
            self._metrics.index_price.set(float(record.index_price))
        if record.moving_average is not None:
            self._metrics.ma30.set(float(record.moving_average))
        if record.target is not None:
            self._metrics.signal_side.set(1 if record.target == OptionKind.PUT.name else -1)
        self._metrics.last_check.set(datetime.now(UTC).timestamp())
        held = f"{position.contracts} x {position.contract.instrument_id}" if position else "flat"
        self._say(
            f"Decision {record.day}: {record.action} ({record.reason})\n"
            f"index {record.index_price} | MA {record.moving_average} | target {record.target}\n"
            f"contract {record.instrument_id} | delta {record.delta} | "
            f"filled {record.filled}/{record.contracts}\n"
            f"position {held} | equity {equity}"
        )
        self._outbox.ping(self._decision_url)

    def fill(self, fill: FillRecord) -> None:
        self._say(
            f"Fill: {fill.side} {fill.contracts} {fill.instrument_id} @ {fill.price} "
            f"(fee {fill.fee})"
        )

    def alert(self, message: str) -> None:
        log.warning(message)
        self._outbox.message(f"[{self._label}] ALERT: {message}")

    def risk_reject(self, rule: str, intent: OrderIntent, detail: str) -> None:
        self._metrics.orders_rejected.labels(rule=rule).inc()
        self._say(
            f"Risk reject [{rule}]: {intent.intent.value} {intent.contracts} "
            f"{intent.contract.instrument_id} @ {intent.limit_price}: {detail}"
        )

    def state_change(self, old: TradingState, new: TradingState, reason: str) -> None:
        self._metrics.set_state(new)
        self.alert(f"trading state {old.value} -> {new.value}: {reason}")

    def order_submitted(self, intent: OrderIntent, order_id: str, dry_run: bool) -> None:
        if dry_run:
            log.info(
                "DRY RUN, not sent: %s %s %s @ %s",
                intent.intent.value, intent.contracts,
                intent.contract.instrument_id, intent.limit_price,
            )  # fmt: skip
            return
        self._metrics.orders_submitted.inc()
        log.info("order %s sent: %s %s", order_id, intent.intent.value, intent.limit_price)

    def lifecycle(self, text: str) -> None:
        self._say(text)
