"""What a strategy's trusted process does for the operator, beside the order path.

The same for every strategy, from what the warden itself observes: the account as it reads
it (published to the main database for the operator's status page, and as metrics) and the
heartbeat. The pause a strategy's command set is read back here at start, so a restart
keeps it.

A failure here is logged and never reaches an order.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Protocol

from arb.core.types import Position
from arb.hosted.guard import Guard
from arb.obs.metrics import Metrics
from arb.store.warden_tables import WardenTables

log = logging.getLogger(__name__)

ALIVE_EVERY = timedelta(minutes=5)
# How often the account is published for the console; its run page reads it as the heartbeat.
PUBLISH_EVERY = timedelta(seconds=60)


class View(Protocol):
    def positions(self) -> Sequence[Position]: ...
    def equity(self) -> Decimal | None: ...
    def margin_ratio(self) -> Decimal | None: ...


class Pinger(Protocol):
    def ping(self, url: str | None) -> None: ...


class Beside:
    def __init__(
        self,
        tables: WardenTables,
        guard: Guard,
        view: View,
        metrics: Metrics,
        pinger: Pinger,
        alive_url: str | None,
        publish_every: timedelta = PUBLISH_EVERY,
    ) -> None:
        self._tables = tables
        self._guard = guard
        self._view = view
        self._metrics = metrics
        self._pinger = pinger
        self._alive_url = alive_url
        self._publish_every = publish_every
        self._published_at: datetime | None = None
        self._alive_at: datetime | None = None
        self._pause_read = False

    def round(self, now: datetime) -> None:
        for part in (self._operator, self._publish, self._alive):
            try:
                part(now)
            except Exception as e:
                log.warning(f"beside the order path: {part.__name__} failed: {e!r}")

    def _operator(self, now: datetime) -> None:
        # Once: from then on the strategy's own command sets it, here and in the table.
        if not self._pause_read:
            self._guard.paused = self._tables.paused()
            self._pause_read = True

    def _publish(self, now: datetime) -> None:
        if self._published_at is not None and now - self._published_at < self._publish_every:
            return
        self._published_at = now
        positions = [p for p in self._view.positions() if p.contracts != 0]
        equity, margin = self._view.equity(), self._view.margin_ratio()
        if equity is not None:
            self._metrics.equity.set(float(equity))
        if margin is not None:
            self._metrics.margin_ratio.set(float(margin))
        self._metrics.position_contracts.set(
            float(sum((p.contracts for p in positions), Decimal(0)))
        )
        self._tables.publish_account(
            now,
            equity,
            margin,
            [(p.contract.instrument_id, p.contracts) for p in positions],
        )

    def _alive(self, now: datetime) -> None:
        if self._alive_at is not None and now - self._alive_at < ALIVE_EVERY:
            return
        self._alive_at = now
        self._pinger.ping(self._alive_url)
