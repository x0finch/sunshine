"""Runs the trend rule once a day and tells the human what it says.

Advice only: it holds no route to an order. It reads public data and the account's equity,
and its only outputs are a notice and its report. It keeps the day it last decided and the
last notice it sent in the strategy's storage, so a restart does not say the day again.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

import httpx

import trend_words as words
from trend_market import OkxError
from trend_rule import (
    DailyPrice,
    IncompleteHistory,
    OptionQuote,
    TrendParams,
    TrendSignal,
    Verdict,
    choose,
    evaluate,
)

log = logging.getLogger(__name__)

POLL_SECS = 30.0
RETRY_EVERY = timedelta(minutes=5)
# After this long without a verdict the day is given up and the human is told.
GIVE_UP_AFTER = timedelta(minutes=45)
STATE_KEY = "state"

SETTINGS = (
    "family",
    "index_symbol",
    "volatility_currency",
    "check_time_utc",
    "delay_mins",
    "catchup_hours",
    "fast_days",
    "slow_days",
    "history_days",
    "rank_window_days",
    "max_rank",
    "expiry_days",
    "target_delta",
    "budget",
    "display_timezone",
)


class Settings:
    def __init__(self, raw: Mapping[str, Any]) -> None:
        missing = [name for name in SETTINGS if raw.get(name) is None]
        if missing:
            raise ValueError(f"missing settings for the trend advisor: {', '.join(missing)}")
        days = raw["expiry_days"]
        hours, minutes = str(raw["check_time_utc"]).split(":")
        self.family = str(raw["family"])
        self.coin = self.family.split("-")[0]
        self.index_symbol = str(raw["index_symbol"])
        self.volatility_currency = str(raw["volatility_currency"])
        self.check_time = time(int(hours), int(minutes))
        # Wait after the check time before reading the day's data: the hourly bars.
        self.delay = timedelta(minutes=float(raw["delay_mins"]))
        self.catchup = timedelta(hours=float(raw["catchup_hours"]))
        self.zone = ZoneInfo(str(raw["display_timezone"]))
        self.params = TrendParams(
            fast_days=int(raw["fast_days"]),
            slow_days=int(raw["slow_days"]),
            history_days=int(raw["history_days"]),
            rank_window_days=int(raw["rank_window_days"]),
            max_rank=float(raw["max_rank"]),
            min_days=int(days["min"]),
            max_days=int(days["max"]),
            target_days=int(days["target"]),
            target_delta=Decimal(str(raw["target_delta"])),
            budget=Decimal(str(raw["budget"])),
        )


class StorageUnread(Exception):
    """The strategy's storage could not be read: whether today was decided is not known."""


class NotSent(Exception):
    """The warden did not take the day's notice."""


RETRIED = (
    IncompleteHistory,
    StorageUnread,
    NotSent,
    httpx.HTTPError,
    OkxError,
    KeyError,
    ValueError,
    TypeError,
)


def reason(error: Exception) -> str:
    """Why the day has no verdict, as the human reads it."""
    if isinstance(error, IncompleteHistory):
        return str(error)
    if isinstance(error, StorageUnread):
        return "策略的存储读不到"
    if isinstance(error, NotSent):
        return "提示没能发出去"
    if isinstance(error, httpx.HTTPError):
        return f"网络请求失败（{type(error).__name__}）"
    if isinstance(error, OkxError):
        return "OKX 返回了错误"
    return f"读到的数据格式不对（{type(error).__name__}）"


class Advisor:
    def __init__(
        self,
        settings: Settings,
        prices: Callable[[], Sequence[DailyPrice]],
        volatility: Callable[[datetime], Mapping[date, float]],
        chain: Callable[[], Sequence[OptionQuote]],
        equity: Callable[[], Decimal | None],
        send: Callable[[str], bool],
        recall: Callable[[str], str | None],
        remember: Callable[[str, str | None], None],
        now: Callable[[], datetime],
    ) -> None:
        self._settings = settings
        self._prices = prices
        self._volatility = volatility
        self._chain = chain
        self._equity = equity
        self._send = send
        self._recall = recall
        self._remember = remember
        self._now = now
        self._recalled = False
        self._looked = False
        self._retry_at: datetime | None = None
        # What the report shows; written on the advisor's thread, read on the node's.
        self._lock = threading.Lock()
        self._done: date | None = None
        self._seen: tuple[TrendSignal, datetime] | None = None
        self._last_notice: words.Notice | None = None
        self._failed = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="trend-advisor", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while True:
            try:
                self.poll()
            except Exception:
                # Nothing here may ever take the process down with it.
                log.exception("trend advisor failed")
            if self._stop.wait(POLL_SECS):
                return

    def poll(self) -> None:
        """One turn of the advisor's thread: the day's decision when it is due, and once
        after a start a look, so the report is filled when the day's check is already over
        or not yet due."""
        self.tick(self._now())
        if not self._looked:
            self._looked = True
            if self._seen is None:
                self.look(self._now())

    def _due(self, day: date) -> datetime:
        return datetime.combine(day, self._settings.check_time, tzinfo=UTC) + self._settings.delay

    def report(self) -> dict[str, Any]:
        now = self._now()
        day = now.astimezone(UTC).date()
        with self._lock:
            seen, notice, failed, done = self._seen, self._last_notice, self._failed, self._done
        due = self._due(day)
        if done == day or now - due > self._settings.catchup:
            next_at = due + timedelta(days=1)
        else:
            # Due already and not done: it decides as soon as its data is ready.
            next_at = max(due, now)
        return words.report(seen, self._settings.params, notice, failed, next_at)

    def look(self, now: datetime) -> None:
        """Fill the report without advising."""
        day = now.astimezone(UTC).date()
        if now < self._due(day):
            day -= timedelta(days=1)
        try:
            signal = evaluate(self._prices(), self._volatility(now), day, self._settings.params)
        except RETRIED as error:
            log.warning("trend advisor: no data for the report (%s)", type(error).__name__)
            with self._lock:
                self._failed = True
            return
        with self._lock:
            self._seen, self._failed = (signal, now), False
        try:
            self._read_storage()
        except StorageUnread as error:
            log.warning("trend advisor: the last notice is not known (%s)", error)

    def tick(self, now: datetime) -> None:
        """Decide today once, after the check time; retry for a while if it cannot."""
        day = now.astimezone(UTC).date()
        settings = self._settings
        due = self._due(day)
        if self._done == day or now < due:
            return
        if now - due > settings.catchup:
            # Started too late in the day: the prices the rule is tested on have moved.
            log.info("trend advisor: past the catch-up window, nothing said for %s", day)
            with self._lock:
                self._done = day
            return
        if self._retry_at is not None and now < self._retry_at:
            return
        try:
            self._read_storage()
            if self._done == day:
                # Decided before a restart.
                return
            advice = self.advise(day, now)
            if advice is not None:
                text, notice = advice
                if not self._send(text):
                    raise NotSent
                with self._lock:
                    self._last_notice = notice
        except RETRIED as error:
            why = reason(error)
            log.warning("trend advisor: no verdict yet (%s: %s)", type(error).__name__, error)
            if now - due < GIVE_UP_AFTER:
                self._retry_at = now + RETRY_EVERY
                return
            with self._lock:
                self._failed = True
            self._send(words.failed(day, why))
        self._retry_at = None
        self._finish(day)

    def advise(self, day: date, now: datetime) -> tuple[str, words.Notice] | None:
        """Today's notice, or None on a quiet day."""
        settings = self._settings
        params = settings.params
        signal = evaluate(self._prices(), self._volatility(now), day, params)
        self._log(signal)
        with self._lock:
            self._seen, self._failed = (signal, now), False
        if signal.verdict is Verdict.QUIET:
            return None
        if signal.verdict is Verdict.TOO_DEAR:
            return words.too_dear(signal, params), (day, Verdict.TOO_DEAR, "")
        assert signal.kind is not None
        picked = choose(self._chain(), day, signal.kind, params)
        if picked is None:
            return words.no_contract(signal, params), (day, Verdict.BUY, "")
        text = words.buy(signal, picked, self._equity(), params, now, settings.coin, settings.zone)
        return text, (day, Verdict.BUY, picked.contract.instrument_id)

    def _read_storage(self) -> None:
        """Once a run: the day last decided and the last notice, as kept before a restart."""
        if self._recalled:
            return
        try:
            raw = self._recall(STATE_KEY)
        except Exception as error:
            raise StorageUnread(str(error)) from error
        self._recalled = True
        if raw is None:
            return
        try:
            kept = json.loads(raw)
            done = date.fromisoformat(kept["done"])
            said = kept.get("notice")
            notice = (
                None
                if said is None
                else (
                    date.fromisoformat(said["day"]),
                    Verdict(said["verdict"]),
                    str(said["symbol"]),
                )
            )
        except (KeyError, ValueError, TypeError) as error:
            log.warning("trend advisor: what it kept cannot be read, starting anew (%r)", error)
            return
        with self._lock:
            self._done, self._last_notice = done, notice

    def _finish(self, day: date) -> None:
        with self._lock:
            self._done = day
            notice = self._last_notice
        said = (
            None
            if notice is None
            else {"day": notice[0].isoformat(), "verdict": notice[1].value, "symbol": notice[2]}
        )
        try:
            self._remember(STATE_KEY, json.dumps({"done": day.isoformat(), "notice": said}))
        except Exception as error:
            # A restart inside today's catch-up window then says the day again.
            log.warning("trend advisor: the day could not be kept (%s)", error)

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
