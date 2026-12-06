"""Runs the trend rule once a day and tells the maintainer what it says.

Advice only, and off the order path by construction: it holds no trading client and no
route to one, reads public data, and its only output is a message. A failure here is
reported and changes nothing else.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import httpx

from arb.config import TrendSettings
from arb.core.signal import IncompleteHistory
from arb.core.trend import TrendSignal, Verdict, choose, evaluate
from arb.core.types import DailyPrice, OptionQuote
from arb.obs import zh
from arb.runtime.okx_rest import OkxError

log = logging.getLogger(__name__)

POLL_SECS = 30.0
RETRY_EVERY = timedelta(minutes=5)
# After this long without data the day is given up and the maintainer is told.
GIVE_UP_AFTER = timedelta(minutes=45)
DATA_ERRORS = (IncompleteHistory, httpx.HTTPError, OkxError, KeyError, ValueError, TypeError)


class TrendAdvisor:
    def __init__(
        self,
        settings: TrendSettings,
        prices: Callable[[], Sequence[DailyPrice]],
        volatility: Callable[[datetime], Mapping[date, float]],
        chain: Callable[[], Sequence[OptionQuote]],
        equity: Callable[[], Decimal | None],
        send: Callable[[str], None],
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._settings = settings
        self._prices = prices
        self._volatility = volatility
        self._chain = chain
        self._equity = equity
        self._send = send
        self._now = now
        self._done: date | None = None
        self._retry_at: datetime | None = None
        # What the status page shows; written here, read by the Telegram thread.
        self._lock = threading.Lock()
        self._seen: tuple[TrendSignal, datetime] | None = None
        # The last message sent: its day, verdict and, for a purchase, the contract.
        self._last_notice: tuple[date, Verdict, str] | None = None
        self._failed = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="trend-advisor", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()

    def status_lines(self) -> list[str]:
        """The advisor's state for the status page."""
        with self._lock:
            seen, notice, failed = self._seen, self._last_notice, self._failed
        return zh.trend_status(seen, self._settings, notice, failed)

    def summary(self) -> str:
        with self._lock:
            seen, failed = self._seen, self._failed
        return zh.trend_summary(seen, failed)

    def look(self, now: datetime) -> None:
        """Fill the status page without advising: used once at start, when the day's
        check is already over or not yet due."""
        day = now.astimezone(UTC).date()
        due = datetime.combine(day, self._settings.check_time, tzinfo=UTC) + self._settings.delay
        if now < due:
            day -= timedelta(days=1)
        try:
            signal = evaluate(self._prices(), self._volatility(now), day, self._settings.params)
        except DATA_ERRORS as exc:
            log.warning("trend advisor: no data for the status page (%s)", type(exc).__name__)
            with self._lock:
                self._failed = True
            return
        with self._lock:
            self._seen, self._failed = (signal, now), False

    def _run(self) -> None:
        try:
            self.tick(self._now())
            if self._seen is None:
                self.look(self._now())
        except Exception:
            log.exception("trend advisor failed at start")
        while not self._stop.wait(POLL_SECS):
            try:
                self.tick(self._now())
            except Exception:
                # Nothing here may ever take the process down with it.
                log.exception("trend advisor failed")

    def tick(self, now: datetime) -> None:
        """Decide today once, after the check time; retry for a while if data is missing."""
        day = now.astimezone(UTC).date()
        settings = self._settings
        due = datetime.combine(day, settings.check_time, tzinfo=UTC) + settings.delay
        if self._done == day or now < due:
            return
        if now - due > settings.catchup:
            # Started too late in the day: the prices the rule is tested on have moved.
            log.info("trend advisor: past the catch-up window, nothing said for %s", day)
            self._done = day
            return
        if self._retry_at is not None and now < self._retry_at:
            return
        try:
            text = self.advise(day, now)
        except DATA_ERRORS as exc:
            reason = f"{type(exc).__name__}: {exc}" if isinstance(exc, IncompleteHistory) else ""
            log.warning("trend advisor: no verdict yet (%s)", reason or type(exc).__name__)
            if now - due >= GIVE_UP_AFTER:
                self._done, self._retry_at = day, None
                with self._lock:
                    self._failed = True
                self._send(zh.trend_failed(day, reason or type(exc).__name__))
            else:
                self._retry_at = now + RETRY_EVERY
            return
        self._done, self._retry_at = day, None
        if text:
            self._send(text)

    def advise(self, day: date, now: datetime) -> str | None:
        """Today's message, or None on a quiet day."""
        params = self._settings.params
        signal = evaluate(self._prices(), self._volatility(now), day, params)
        self._log(signal)
        with self._lock:
            self._seen, self._failed = (signal, now), False
        if signal.verdict is Verdict.QUIET:
            return None
        if signal.verdict is Verdict.TOO_DEAR:
            self._note(day, Verdict.TOO_DEAR, "")
            return zh.trend_too_dear(signal, params)
        assert signal.kind is not None
        picked = choose(self._chain(), day, signal.kind, params)
        if picked is None:
            self._note(day, Verdict.BUY, "")
            return zh.trend_no_contract(signal, params)
        self._note(day, Verdict.BUY, picked.contract.instrument_id)
        return zh.trend_buy(signal, picked, self._equity(), params, now)

    def _note(self, day: date, verdict: Verdict, symbol: str) -> None:
        with self._lock:
            self._last_notice = (day, verdict, symbol)

    @staticmethod
    def _log(signal: TrendSignal) -> None:
        log.info(
            "trend %s",
            json.dumps(
                {
                    "day": signal.day.isoformat(),
                    "verdict": signal.verdict.value,
                    "kind": signal.kind.name if signal.kind else None,
                    "price": float(signal.price),
                    "fast": round(signal.fast, 2),
                    "slow": round(signal.slow, 2),
                    "volatility": round(signal.volatility, 4),
                    "rank": round(signal.rank, 4),
                }
            ),
        )
