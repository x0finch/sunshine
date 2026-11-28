from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from datetime import UTC, datetime, time
from decimal import Decimal

import httpx

from arb.core.quote_board import Snapshot
from arb.core.types import DailyPrice
from arb.runtime.okx_rest import AccountSnapshot, OkxError, OkxRest

log = logging.getLogger(__name__)

FAILURES_BEFORE_ALERT = 6


class VenuePoller:
    """Keeps venue truth fresh: equity, margin ratio, positions, index history, and the
    book of the contracts in focus (held, or being worked).

    Runs on its own thread so a slow HTTP call never stalls the trading loop; readers
    get the last good snapshot and decide for themselves whether it is fresh enough.
    """

    def __init__(
        self,
        rest: OkxRest,
        currency: str,
        family: str,
        index_symbol: str,
        history_days: int,
        check_time: time,
        interval_secs: float,
        with_account: bool,
        paper_equity: Decimal | None,
        on_error: Callable[[str], None],
    ) -> None:
        self._rest = rest
        self._currency = currency
        self._family = family
        self._index_symbol = index_symbol
        self._history_days = history_days
        self._check_time = check_time
        self._interval = interval_secs
        self._with_account = with_account
        self._paper_equity = paper_equity
        self._on_error = on_error
        self._lock = threading.Lock()
        self._account: AccountSnapshot | None = None
        self._history: list[DailyPrice] = []
        self._focus: frozenset[str] = frozenset()
        self._snapshots: dict[str, Snapshot] = {}
        self._stop = threading.Event()
        self._failures = 0
        self._thread = threading.Thread(target=self._run, name="venue-poller", daemon=True)

    def start(self) -> None:
        self.refresh()
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(self._interval + 15)

    def account(self) -> AccountSnapshot | None:
        with self._lock:
            return self._account

    def set_focus(self, symbols: frozenset[str]) -> None:
        """Venue symbols whose book is read from the venue on every poll."""
        with self._lock:
            self._focus = symbols
            self._snapshots = {s: q for s, q in self._snapshots.items() if s in symbols}

    def snapshots(self) -> dict[str, Snapshot]:
        with self._lock:
            return dict(self._snapshots)

    def history(self) -> list[DailyPrice]:
        with self._lock:
            return list(self._history)

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            self.refresh()

    def _history_due(self, now: datetime) -> bool:
        due_today = now.time() >= self._check_time
        latest = self._history[-1].day if self._history else None
        return latest is None or (due_today and latest < now.date())

    def refresh(self) -> None:
        try:
            if self._history_due(datetime.now(UTC)):
                history = self._rest.daily_index_prices(self._index_symbol, self._history_days)
                with self._lock:
                    self._history = history
            if self._with_account:
                snapshot = self._rest.account(self._currency, self._family)
                with self._lock:
                    self._account = snapshot
            elif self._paper_equity is not None:
                # No credentials: a stand-in flat account so a dry run can still decide.
                paper = AccountSnapshot(datetime.now(UTC), self._paper_equity, None, {})
                with self._lock:
                    self._account = paper
            with self._lock:
                focus = self._focus
            for symbol in sorted(focus):
                snapshot_ = self._rest.snapshot(symbol)
                with self._lock:
                    if symbol in self._focus:
                        self._snapshots[symbol] = snapshot_
            self._failures = 0
        except (httpx.HTTPError, OkxError, KeyError, ValueError) as exc:
            self._failures += 1
            log.warning("venue poll failed: %s", type(exc).__name__)
            if self._failures == FAILURES_BEFORE_ALERT:
                self._on_error(f"venue polling has failed {self._failures} times in a row")
