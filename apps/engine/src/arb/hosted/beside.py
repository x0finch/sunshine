"""What a strategy's trusted process does for the operator, beside the order path.

The same for every strategy: the heartbeat the console reads (`strategy_reports.beat_at`) and
the alive ping. The platform reads nothing of the venue for display: a strategy says what it
holds in its own report. The pause a strategy's command set is read back here at start, so a
restart keeps it.

A failure here is logged and never reaches an order.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Protocol

from arb.hosted.guard import Guard
from arb.store.warden_tables import WardenTables

log = logging.getLogger(__name__)

ALIVE_EVERY = timedelta(minutes=5)
# How often the warden beats for the console's run board.
BEAT_EVERY = timedelta(seconds=60)


class Pinger(Protocol):
    def ping(self, url: str | None) -> None: ...


class Beside:
    def __init__(
        self,
        tables: WardenTables,
        guard: Guard,
        pinger: Pinger,
        alive_url: str | None,
        beat_every: timedelta = BEAT_EVERY,
    ) -> None:
        self._tables = tables
        self._guard = guard
        self._pinger = pinger
        self._alive_url = alive_url
        self._beat_every = beat_every
        self._beat_at: datetime | None = None
        self._alive_at: datetime | None = None
        self._pause_read = False

    def round(self, now: datetime) -> None:
        for part in (self._operator, self._beat, self._alive):
            try:
                part(now)
            except Exception as e:
                log.warning(f"beside the order path: {part.__name__} failed: {e!r}")

    def _operator(self, now: datetime) -> None:
        g = self._guard
        # Once: from then on the strategy's own command sets it, here and in the table. A
        # close-all a previous process left running is taken up again.
        if not self._pause_read:
            g.paused = self._tables.paused()
            if self._tables.closing():
                g.close_asked = g.close_stored = True
            self._pause_read = True
            return
        if g.close_stored and not g.close_asked and not g.forced.active:
            self._tables.set_closing(False)
            g.close_stored = False

    def _beat(self, now: datetime) -> None:
        if self._beat_at is not None and now - self._beat_at < self._beat_every:
            return
        self._beat_at = now
        self._tables.beat(now)

    def _alive(self, now: datetime) -> None:
        if self._alive_at is not None and now - self._alive_at < ALIVE_EVERY:
            return
        self._alive_at = now
        self._pinger.ping(self._alive_url)
