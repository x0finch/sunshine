"""Looks once a day and lists zero-cost collars, on a signal or on request.

Advice only: it holds no trading client, reads public data, and its only output is text for
the human. It works on a thread of its own, so a slow read never holds up a report or the
answer to a press.

What it must not forget across a restart is kept in its storage: the day it last
looked, so a day is looked at once, and the day it last sent a signal, so one spell is one
message. While that storage cannot be read it does not look.
"""

from __future__ import annotations

import json
import logging
import queue
import threading
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx

import sunshine

import collar_words as words
from collar_market import OkxError, Reads
from collar_rule import Collar, DailyPrice, IncompleteHistory, Mood, Reading, read
from collar_rule import offers as collars
from collar_settings import Settings

log = logging.getLogger(__name__)

POLL_SECS = 30.0
RETRY_EVERY = timedelta(minutes=5)
GIVE_UP_AFTER = timedelta(minutes=45)
# A top-up re-reads this many days it already has, so a late-arriving close is not missed.
TOP_UP_OVERLAP_DAYS = 2
# ArithmeticError: a number the venue sent that is not one (decimal.InvalidOperation).
DATA_ERRORS = (
    IncompleteHistory,
    httpx.HTTPError,
    OkxError,
    LookupError,
    ValueError,
    TypeError,
    ArithmeticError,
)
STATE_KEY = "collar"


def _day(raw: object) -> date | None:
    try:
        return date.fromisoformat(raw) if isinstance(raw, str) else None
    except ValueError:
        return None


class Advisor:
    def __init__(
        self,
        settings: Settings,
        reads: Reads,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._settings = settings
        self._reads = reads
        self._now = now
        self._recalled = False
        self._done: date | None = None
        self._retry_at: datetime | None = None
        # The full history takes many requests, so it is read once and then topped up
        # with the days that have ended since. The price is read fresh every time.
        self._closes: tuple[date, dict[date, DailyPrice]] | None = None
        # Written by this thread, read by the report on the runner's.
        self._lock = threading.Lock()
        self._seen: Reading | None = None
        self._felt: Mood | None = None
        self._pushed: date | None = None
        self._failed = False
        self._asked: queue.Queue[bool] = queue.Queue()
        self._looked = threading.Event()
        self._thread = threading.Thread(target=self._run, name="collar-advisor", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._asked.put(False)

    def await_first_look(self, secs: float) -> None:
        """Returns once the look it takes at its start has ended, or after `secs`."""
        self._looked.wait(secs)

    def ask(self) -> None:
        """A human asked for the list: it is worked out on the advisor's thread and sent."""
        self._asked.put(True)

    def report(self) -> dict[str, Any]:
        with self._lock:
            view = words.View(self._seen, self._felt, self._pushed, self._done, self._failed)
        return words.report(view, self._settings, self._now())

    def on_request(self) -> list[str]:
        """The collars on offer right now, whatever the signal says."""
        now = self._now()
        try:
            reading, mood, found = self._look(now)
        except DATA_ERRORS as exc:
            log.warning(f"collar advisor: request failed ({type(exc).__name__})")
            return [words.unavailable()]
        return words.offers(reading, mood, found, self._settings.params, now, asked=True)

    def _run(self) -> None:
        try:
            self.tick(self._now())
            if self._seen is None:
                self._look(self._now(), with_chain=False)
        except DATA_ERRORS as exc:
            log.warning(f"collar advisor: nothing to show yet ({type(exc).__name__})")
            with self._lock:
                self._failed = True
        except Exception:
            log.exception("collar advisor failed at start")
        finally:
            self._looked.set()
        while True:
            try:
                asked = self._asked.get(timeout=POLL_SECS)
            except queue.Empty:
                asked = None
            if asked is False:
                return
            try:
                if asked:
                    self._say(self.on_request())
                self.tick(self._now())
            except Exception:
                # Nothing here may ever take the process down with it.
                log.exception("collar advisor failed")

    def tick(self, now: datetime) -> None:
        """Look once a day after the check time; push the offers only on a signal."""
        day = now.astimezone(UTC).date()
        settings = self._settings
        due = datetime.combine(day, settings.check_time, tzinfo=UTC) + settings.delay
        if now < due or not self._recall() or self._done == day:
            return
        if now - due > settings.catchup:
            self._finish(day)
            return
        if self._retry_at is not None and now < self._retry_at:
            return
        try:
            reading, mood, found = self._look(now)
        except DATA_ERRORS as exc:
            log.warning(f"collar advisor: no reading yet ({type(exc).__name__})")
            if now - due >= GIVE_UP_AFTER:
                with self._lock:
                    self._failed = True
                self._say([words.failed(day)])
                self._finish(day)
            else:
                self._retry_at = now + RETRY_EVERY
            return
        pushed = self._pushed
        # A signal lasts for days; one message per spell is enough.
        if reading.fired and not (pushed and day - pushed < settings.repeat_after):
            params = settings.params
            # A list the warden refused whole is sent on the next day the signal still holds.
            if self._say(words.offers(reading, mood, found, params, now, asked=False)):
                with self._lock:
                    self._pushed = day
        self._finish(day)

    def _recall(self) -> bool:
        """What an earlier run kept; False while its storage cannot be read."""
        if self._recalled:
            return True
        try:
            raw = sunshine.recall(STATE_KEY)
        except Exception as error:
            log.warning(f"collar advisor: memory unavailable, not looking: {error}")
            return False
        try:
            kept = json.loads(raw) if raw else {}
        except ValueError:
            kept = {}
        if isinstance(kept, dict):
            with self._lock:
                self._done, self._pushed = _day(kept.get("done")), _day(kept.get("pushed"))
        self._recalled = True
        return True

    def _finish(self, day: date) -> None:
        with self._lock:
            self._done, pushed = day, self._pushed
        self._retry_at = None
        kept = {"done": day.isoformat(), "pushed": pushed.isoformat() if pushed else None}
        try:
            sunshine.remember(STATE_KEY, json.dumps(kept))
        except Exception as error:
            # This run still knows; after a restart the day may be looked at again.
            log.warning(f"collar advisor: the day could not be kept: {error}")

    @staticmethod
    def _say(notices: list[str]) -> bool:
        """Sends the notices in order; False when not even the first was taken."""
        for number, text in enumerate(notices):
            try:
                sent = sunshine.notify(text)
            except Exception as error:
                log.warning(f"collar advisor: notice not sent: {error}")
                sent = False
            if not sent:
                log.warning(f"collar advisor: notices {number + 1} to {len(notices)} not sent")
                return number > 0
        return True

    def _history_for(self, day: date, days: int) -> list[DailyPrice]:
        symbol = self._settings.index_symbol
        if self._closes is None:
            known = {p.day: p for p in self._reads.daily_index_closes(symbol, days)}
        elif self._closes[0] == day:
            return list(self._closes[1].values())
        else:
            known = dict(self._closes[1])
            top_up = (day - max(known)).days + TOP_UP_OVERLAP_DAYS
            known.update((p.day, p) for p in self._reads.daily_index_closes(symbol, top_up))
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
        price = self._reads.index_price(self._settings.index_symbol)
        reading = read(closes, price, day, params)
        try:
            mood: Mood | None = self._reads.fear_greed()
        except DATA_ERRORS as exc:
            # The index is for display; the rule and the offers do not need it.
            log.warning(f"collar advisor: no mood index ({type(exc).__name__})")
            mood = None
        chain = self._reads.option_chain(self._settings.family) if with_chain else []
        found = collars(chain, price, day, params)
        with self._lock:
            self._seen, self._failed = reading, False
            self._felt = mood or self._felt
        log.info(
            "collar "
            + json.dumps(
                {
                    "day": day.isoformat(),
                    "price": float(price),
                    "from_high": round(float(reading.from_high), 4),
                    "rise": round(float(reading.rise), 4),
                    "fired": reading.fired,
                    "mood": mood.value if mood else None,
                    "offers": len(found),
                }
            )
        )
        return reading, mood, found
