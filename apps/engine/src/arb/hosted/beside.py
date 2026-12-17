"""What a strategy's trusted process does for the operator, beside the order path.

The heartbeat and the alive ping every hosted code's process gives (`arb.hosted.services`),
and what only a strategy has: the pause its command set is read back here at start, so a
restart keeps it, and a close-all a previous process left running is taken up again. The
platform reads nothing of the venue for display: a strategy says what it holds in its own
report.

A failure here is logged and never reaches an order.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta

from arb.hosted.guard import Guard
from arb.hosted.services import BEAT_EVERY, Heartbeat, Pinger
from arb.store.warden_tables import WardenTables

log = logging.getLogger(__name__)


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
        self._heartbeat = Heartbeat(tables, pinger, alive_url, beat_every)
        self._pause_read = False

    def round(self, now: datetime) -> None:
        try:
            self._operator(now)
        except Exception as e:
            log.warning(f"beside the order path: _operator failed: {e!r}")
        self._heartbeat.round(now)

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
