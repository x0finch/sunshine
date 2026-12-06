"""Shows market mood every day and lists zero-cost collars, on a signal or on request.

Advice only, like the trend advisor: it holds no trading client, reads public data, and
its only output is text. A failure here is reported and changes nothing else.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import httpx

from arb.config import CollarSettings
from arb.core.collar import Collar, Mood, Reading, offers, read
from arb.core.signal import IncompleteHistory
from arb.core.types import DailyPrice, OptionQuote
from arb.obs import zh
from arb.runtime.okx_rest import OkxError

log = logging.getLogger(__name__)

POLL_SECS = 30.0
RETRY_EVERY = timedelta(minutes=5)
GIVE_UP_AFTER = timedelta(minutes=45)
# A top-up re-reads this many days it already has, so a late-arriving close is not missed.
TOP_UP_OVERLAP_DAYS = 2
DATA_ERRORS = (IncompleteHistory, httpx.HTTPError, OkxError, KeyError, ValueError, TypeError)


class CollarAdvisor:
    def __init__(
        self,
        settings: CollarSettings,
        history: Callable[[int], Sequence[DailyPrice]],
        price: Callable[[], Decimal],
        chain: Callable[[], Sequence[OptionQuote]],
        mood: Callable[[], Mood],
        send: Callable[[str], None],
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._settings = settings
        self._history = history
        self._price = price
        self._chain = chain
        self._mood = mood
        self._send = send
        self._now = now
        self._done: date | None = None
        self._retry_at: datetime | None = None
        # The full history takes many requests, so it is read once and then topped up
        # with the days that have ended since. The price is read fresh every time.
        self._closes: tuple[date, dict[date, DailyPrice]] | None = None
        # Written by this thread and by a button press, read by the status page.
        self._lock = threading.Lock()
        self._seen: tuple[Reading, datetime] | None = None
        self._felt: Mood | None = None
        self._pushed: date | None = None
        self._failed = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="collar-advisor", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()

    def status_lines(self) -> list[str]:
        with self._lock:
            seen, felt, pushed, failed = self._seen, self._felt, self._pushed, self._failed
        return zh.collar_status(seen, felt, self._settings, pushed, failed)

    def summary(self) -> str:
        with self._lock:
            seen, felt, failed = self._seen, self._felt, self._failed
        return zh.collar_summary(seen, felt, failed)

    def on_request(self) -> str:
        """The collars on offer right now, whatever the signal says."""
        now = self._now()
        try:
            reading, mood, found = self._look(now)
        except DATA_ERRORS as exc:
            log.warning("collar advisor: request failed (%s)", type(exc).__name__)
            return zh.collar_unavailable()
        return zh.collar_offers(reading, mood, found, self._settings, now, asked=True)

    def _run(self) -> None:
        try:
            self.tick(self._now())
            if self._seen is None:
                self._look(self._now(), with_chain=False)
        except DATA_ERRORS as exc:
            log.warning("collar advisor: nothing to show yet (%s)", type(exc).__name__)
            with self._lock:
                self._failed = True
        except Exception:
            log.exception("collar advisor failed at start")
        while not self._stop.wait(POLL_SECS):
            try:
                self.tick(self._now())
            except Exception:
                # Nothing here may ever take the process down with it.
                log.exception("collar advisor failed")

    def tick(self, now: datetime) -> None:
        """Look once a day after the check time; push the offers only on a signal."""
        day = now.astimezone(UTC).date()
        settings = self._settings
        due = datetime.combine(day, settings.check_time, tzinfo=UTC) + settings.delay
        if self._done == day or now < due:
            return
        if now - due > settings.catchup:
            self._done = day
            return
        if self._retry_at is not None and now < self._retry_at:
            return
        try:
            reading, mood, found = self._look(now)
        except DATA_ERRORS as exc:
            log.warning("collar advisor: no reading yet (%s)", type(exc).__name__)
            if now - due >= GIVE_UP_AFTER:
                self._done, self._retry_at = day, None
                with self._lock:
                    self._failed = True
                self._send(zh.collar_failed(day))
            else:
                self._retry_at = now + RETRY_EVERY
            return
        self._done, self._retry_at = day, None
        with self._lock:
            pushed = self._pushed
        # A signal lasts for days; one message per spell is enough.
        if not reading.fired or (pushed and day - pushed < settings.repeat_after):
            return
        with self._lock:
            self._pushed = day
        self._send(zh.collar_offers(reading, mood, found, settings, now, asked=False))

    def _history_for(self, day: date, days: int) -> list[DailyPrice]:
        if self._closes is None:
            known = {p.day: p for p in self._history(days)}
        elif self._closes[0] == day:
            return list(self._closes[1].values())
        else:
            known = dict(self._closes[1])
            missing = (day - max(known)).days
            known.update((p.day, p) for p in self._history(missing + TOP_UP_OVERLAP_DAYS))
            for old in [d for d in known if d < day - timedelta(days=days)]:
                del known[old]
        self._closes = (day, known)
        return list(known.values())

    def _look(
        self, now: datetime, with_chain: bool = True
    ) -> tuple[Reading, Mood | None, list[Collar]]:
        day = now.astimezone(UTC).date()
        params = self._settings.params
        closes = self._history_for(day, params.high_days)
        price = self._price()
        reading = read(closes, price, day, params)
        try:
            mood: Mood | None = self._mood()
        except DATA_ERRORS as exc:
            # The index is for display; the rule and the offers do not need it.
            log.warning("collar advisor: no mood index (%s)", type(exc).__name__)
            mood = None
        found = offers(self._chain(), price, day, params) if with_chain else []
        with self._lock:
            self._seen, self._failed = (reading, now), False
            self._felt = mood or self._felt
        log.info(
            "collar %s",
            json.dumps(
                {
                    "day": day.isoformat(),
                    "price": float(price),
                    "from_high": round(float(reading.from_high), 4),
                    "rise": round(float(reading.rise), 4),
                    "fired": reading.fired,
                    "mood": mood.value if mood else None,
                    "offers": len(found),
                }
            ),
        )
        return reading, mood, found
