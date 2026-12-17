"""What every hosted code's trusted process offers it, whether the code trades or not.

A strategy's warden and a data source's each run these: the code's memory and notices
(`arb.hosted.facilities`), its commands and report, the heartbeat its lifecycle reads, and the
venue's account as a read-only key shows it, when it holds one. None of them needs an order
desk, a router, an item key or the signing machine; a strategy's warden adds those
(`arb.hosted.warden`), a source's has none (`arb.hosted.source`).

Everything here is off the order path: a database that does not answer is reported to the code
and stops nothing.
"""

from __future__ import annotations

import logging
import os
import socket
import threading
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, Protocol

from arb.hosted.facilities import Facilities
from arb.hosted.restview import VenueView
from arb.items.contracts import panel_problems, reply_problems, report_problems
from arb.orders import Position
from arb.store.warden_tables import WardenTables
from sunshine.wire import Lines, WireError

log = logging.getLogger(__name__)

ALIVE_EVERY = timedelta(minutes=5)
# How often the warden beats for the console's run board.
BEAT_EVERY = timedelta(seconds=60)
# A report is kept this long as history, for the dashboard's trend lines.
HISTORY_KEPT = timedelta(days=90)
# A press made while the code was not running, and left longer than a press request lives
# (ten minutes, as the console signs it): it is not acted on long after, in a later run, maybe
# of another version or environment.
STALE_PRESS = timedelta(minutes=10)


@dataclass(frozen=True)
class EndedPress:
    """What a press is answered with when the code never did: `unanswered` for one it took
    before its process ended (whether it acted is unknown, so it is not handed over again,
    which could act twice), `untaken` for one left too long while nothing ran."""

    unanswered: str
    untaken: str


class Pinger(Protocol):
    def ping(self, url: str | None) -> None: ...


class Heartbeat:
    """The beat the lifecycle and the console read (`strategy_reports.beat_at`), and the alive
    ping. A failure is logged and stops nothing."""

    def __init__(
        self,
        tables: WardenTables,
        pinger: Pinger,
        alive_url: str | None,
        beat_every: timedelta = BEAT_EVERY,
    ) -> None:
        self._tables = tables
        self._pinger = pinger
        self._alive_url = alive_url
        self._beat_every = beat_every
        self._beat_at: datetime | None = None
        self._alive_at: datetime | None = None

    def round(self, now: datetime) -> None:
        for part in (self._beat, self._alive):
            try:
                part(now)
            except Exception as e:
                log.warning(f"beside the order path: {part.__name__} failed: {e!r}")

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


class CodeCommands:
    """The warden's side of a hosted code's commands and report.

    The code declares commands in Telegram's shape (panel.schema.json); a human presses one on
    the console, approved with a passkey and held by the supervisor, which adds the press to
    `strategy_commands`. The code takes presses here and answers each. It also reports itself
    (report.schema.json): the last good report is kept with the time it arrived, and the code
    is told when a human asked for a new one (刷新).
    """

    def __init__(
        self,
        tables: WardenTables,
        ended: EndedPress,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._tables = tables
        self._ended = ended
        self._clock = clock
        self._published: dict[str, Any] | None = None
        self._refresh_seen: datetime | None = None

    def end_unanswered(self) -> None:
        """Run once as the process starts, before the code takes any press."""
        try:
            ended = self._tables.end_unanswered({"text": self._ended.unanswered})
            stale = self._tables.end_untaken(
                {"text": self._ended.untaken}, self._clock() - STALE_PRESS
            )
        except Exception:
            log.exception("presses a previous run left could not be ended")
            return
        for request in ended:
            log.warning("press %s was taken and never answered; ended as unknown", request)
        for request in stale:
            log.warning("press %s was made while the code was not running; not acted on", request)

    # What the code asks over its socket.

    def panel(self, message: dict[str, Any]) -> dict[str, Any]:
        panel = message.get("panel")
        problems = panel_problems(panel)
        if problems:
            return refused(f"不是合格的命令面板：{problems[0]}")
        assert isinstance(panel, dict)
        if panel != self._published:
            try:
                self._tables.publish_panel(panel)
            except Exception as e:
                return unavailable(e)
            self._published = panel
        return {"stored": True}

    def presses(self, _message: dict[str, Any]) -> dict[str, Any]:
        """The presses not yet taken, oldest first, marked taken; and whether a human asked
        for a new report since the last time this said so."""
        try:
            taken = self._tables.take_presses()
            asked = self._tables.refresh_asked()
        except Exception as e:
            return unavailable(e)
        report = asked is not None and asked != self._refresh_seen
        self._refresh_seen = asked
        return {"presses": [p._asdict() for p in taken], "report": report}

    def report(self, message: dict[str, Any]) -> dict[str, Any]:
        """Keeps the code's report and adds it to its history; one that breaks its schema or
        caps is refused and the last good one stays."""
        report = message.get("report")
        problems = report_problems(report)
        if problems:
            return refused(f"不是合格的报告：{problems[0]}")
        assert isinstance(report, dict)
        now = self._clock()
        try:
            self._tables.publish_report(report, now)
        except Exception as e:
            return unavailable(e)
        try:
            self._tables.keep_report(report, now, now - HISTORY_KEPT)
        except Exception:
            # The latest report is kept; only the trend misses a point.
            log.exception("the report was kept, but not added to its history")
        return {"stored": True}

    def answer(self, message: dict[str, Any]) -> dict[str, Any]:
        request, reply = message.get("request"), message.get("reply")
        if not isinstance(request, str):
            return refused("回应须写明是哪次按键的请求")
        problems = reply_problems(reply)
        if problems:
            return refused(f"不是合格的回应：{problems[0]}")
        assert isinstance(reply, dict)
        try:
            self._tables.answer(request, reply)
        except Exception as e:
            return unavailable(e)
        return {"stored": True}


def refused(detail: str) -> dict[str, Any]:
    return {"status": "refused", "detail": detail}


def unavailable(e: Exception) -> dict[str, Any]:
    log.warning(f"commands: the main database did not answer: {e!r}")
    detail = f"主数据库没有应答（{type(e).__name__}）"
    return {"error": "unavailable", "detail": detail}


# Called with a currency when the asker named one, with nothing otherwise.
Account = Callable[..., dict[str, Any]]


def account_reader(view: VenueView, default: str) -> Account:
    """Equity in the currency asked for, and every position, as the warden reads them.

    The code holds the same read-only key, so this tells it nothing it could not read.
    """

    def read(currency: str | None = None) -> dict[str, Any]:
        currency = currency or default
        out: dict[str, Any] = {"currency": currency, "equity": None, "positions": []}
        try:
            equity = view.equity(currency)
            out["positions"] = [
                _held(p, view.avg_open_price(p.instrument.instrument_id)) for p in view.positions()
            ]
            out["equity"] = None if equity is None else str(equity)
        except Exception as e:
            # The venue did not answer: the code learns that.
            out["detail"] = f"读不到交易所账户（{type(e).__name__}）"
        return out

    return read


def _held(position: Position, avg_price: Decimal | None) -> dict[str, str]:
    held = {"instrument": position.instrument.instrument_id, "contracts": str(position.size)}
    if avg_price is not None:
        held["avg_price"] = str(avg_price)
    return held


# The socket's ops for a code's commands and report, each a method of `CodeCommands`.
COMMAND_OPS = {"panel": "panel", "presses": "presses", "answer": "answer", "report": "report"}


@dataclass(frozen=True)
class Services:
    """What a trusted process answers every hosted code, on its socket and each round."""

    facilities: Facilities | None = None
    commands: CodeCommands | None = None
    account: Account | None = None
    heartbeat: Heartbeat | None = None

    def answer(self, message: Any) -> dict[str, Any] | None:
        """The answer to one of these services' questions; None when it is not one."""
        op = message.get("op") if isinstance(message, dict) else None
        if op in ("state", "notify") and self.facilities is not None:
            asked = self.facilities.state if op == "state" else self.facilities.notify
            return safely(lambda: asked(message))
        if op in COMMAND_OPS and self.commands is not None:
            asked = getattr(self.commands, COMMAND_OPS[op])
            return safely(lambda: asked(message))
        if op == "account" and self.account is not None:
            currency = message.get("currency")
            read = self.account
            return safely(lambda: read(currency) if isinstance(currency, str) else read())
        return None

    def round(self, now: datetime) -> None:
        if self.heartbeat is not None:
            self.heartbeat.round(now)


def safely(read: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    try:
        return read()
    except Exception as e:
        log.warning(f"orders socket: {e!r}")
        return {"error": type(e).__name__}


def listen(path: str, answer: Callable[[Any], dict[str, Any]]) -> socket.socket:
    """The code's socket: one JSON question per line, each answered by `answer`."""
    if os.path.exists(path):
        os.unlink(path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o660)
    server.listen(4)

    def session(conn: socket.socket) -> None:
        lines = Lines(conn)
        with conn:
            while True:
                try:
                    message = lines.read()
                except (WireError, OSError) as e:
                    log.warning(f"orders socket: {e}")
                    return
                if message is None:
                    return
                answered = answer(message)
                try:
                    lines.write(answered)
                except OSError as e:
                    # The asker left before its answer: what was asked is done either way.
                    log.warning(f"orders socket: {e}")
                    return

    def accept() -> None:
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=session, args=(conn,), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    return server
