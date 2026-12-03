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
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="trend-advisor", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()

    def _run(self) -> None:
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
        if signal.verdict is Verdict.QUIET:
            return None
        if signal.verdict is Verdict.TOO_DEAR:
            return zh.trend_too_dear(signal, params)
        assert signal.kind is not None
        picked = choose(self._chain(), day, signal.kind, params)
        if picked is None:
            return zh.trend_no_contract(signal, params)
        return zh.trend_buy(signal, picked, self._equity(), params, now)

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
