"""The warden's side of a strategy's commands and report (#86, #92).

A strategy declares commands in Telegram's shape (panel.schema.json); a human presses one on
the console, approved with a passkey and held by the supervisor, which adds the press to
`strategy_commands`. The code takes presses here and answers each; its callback decides what a
press means, and any order it places waits for the human at the signer like every other. The
platform judges no command's risk.

The code also reports itself (report.schema.json): the warden keeps the last good report with
the time it arrived, and tells the code when a human asked for a new one (刷新).

Pause, resume and close are the platform's default commands. The code's interface
(`sunshine.commands`) answers them by asking here: `opens` keeps the strategy's opens paused
(the desk refuses them) and `close_all` runs the warden's close of every short. A remote
strategy has no code here, so its host answers the defaults itself (`answer_defaults`).

Everything here is off the order path: a database that does not answer is reported to the code
and never stops an order.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from arb.hosted.guard import Guard
from arb.items.contracts import panel_problems, reply_problems, report_problems
from arb.store.warden_tables import Press, WardenTables

log = logging.getLogger(__name__)

PAUSE, RESUME, CLOSE = "pause", "resume", "close"
DEFAULT_WORDS = {PAUSE: "暂停开仓", RESUME: "恢复开仓", CLOSE: "立刻平仓"}


def default_panel(paused: bool) -> dict[str, Any]:
    """The platform's commands, as a strategy that declares none of its own shows them."""
    first = RESUME if paused else PAUSE
    return {
        "defaults": [
            {"command": first, "description": DEFAULT_WORDS[first]},
            {"command": CLOSE, "description": DEFAULT_WORDS[CLOSE]},
        ],
        "commands": [],
    }


# A press the code took and never answered before its process ended: whether it acted on it is
# unknown, so it is ended with this rather than handed over again, which could act twice.
UNANSWERED = {"text": "策略在回应这次按键前重启，结果未知；请先看策略报告，需要时再按一次"}
# A press made while the strategy was not running, and left longer than a press request lives
# (ten minutes, as the console signs it): it is not acted on long after, in a later run, maybe
# of another version or environment.
UNTAKEN = {"text": "按下时策略未在运行，这次按键未执行；需要时请再按一次"}
STALE_PRESS = timedelta(minutes=10)


class Commands:
    def __init__(
        self,
        tables: WardenTables,
        guard: Guard,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._tables = tables
        self._guard = guard
        self._clock = clock
        self._published: dict[str, Any] | None = None
        self._refresh_seen: datetime | None = None

    def end_unanswered(self) -> None:
        """Run once as the process starts, before the code takes any press."""
        try:
            ended = self._tables.end_unanswered(UNANSWERED)
            stale = self._tables.end_untaken(UNTAKEN, self._clock() - STALE_PRESS)
        except Exception:
            log.exception("presses a previous run left could not be ended")
            return
        for request in ended:
            log.warning("press %s was taken and never answered; ended as unknown", request)
        for request in stale:
            log.warning(
                "press %s was made while the strategy was not running; not acted on", request
            )

    # What the code asks over its socket.

    def panel(self, message: dict[str, Any]) -> dict[str, Any]:
        panel = message.get("panel")
        problems = panel_problems(panel)
        if problems:
            return _refused(f"not a panel: {problems[0]}")
        assert isinstance(panel, dict)
        if panel != self._published:
            try:
                self._tables.publish_panel(panel)
            except Exception as e:
                return _unavailable(e)
            self._published = panel
        return {"stored": True}

    def presses(self, _message: dict[str, Any]) -> dict[str, Any]:
        """The presses not yet taken, oldest first, marked taken; whether opens are paused; and
        whether a human asked for a new report since the last time this said so."""
        try:
            taken = self._tables.take_presses()
            asked = self._tables.refresh_asked()
        except Exception as e:
            return _unavailable(e)
        report = asked is not None and asked != self._refresh_seen
        self._refresh_seen = asked
        return {
            "presses": [p._asdict() for p in taken],
            "paused": self._guard.paused,
            "report": report,
        }

    def report(self, message: dict[str, Any]) -> dict[str, Any]:
        """Keeps the code's report; one that breaks its schema or caps is refused and the last
        good one stays."""
        report = message.get("report")
        problems = report_problems(report)
        if problems:
            return _refused(f"not a report: {problems[0]}")
        assert isinstance(report, dict)
        try:
            self._tables.publish_report(report, self._clock())
        except Exception as e:
            return _unavailable(e)
        return {"stored": True}

    def answer(self, message: dict[str, Any]) -> dict[str, Any]:
        request, reply = message.get("request"), message.get("reply")
        if not isinstance(request, str):
            return _refused("an answer names the press's request")
        problems = reply_problems(reply)
        if problems:
            return _refused(f"not a reply: {problems[0]}")
        assert isinstance(reply, dict)
        try:
            self._tables.answer(request, reply)
        except Exception as e:
            return _unavailable(e)
        return {"stored": True}

    def opens(self, message: dict[str, Any]) -> dict[str, Any]:
        """Whether the strategy's opens are paused; with `paused`, sets it first."""
        if "paused" in message:
            paused = message["paused"]
            if not isinstance(paused, bool):
                return _refused("paused is true or false")
            try:
                self._tables.set_paused(paused)
            except Exception as e:
                return _unavailable(e)
            self._guard.paused = paused
        return {"paused": self._guard.paused}

    def close_all(self, _message: dict[str, Any]) -> dict[str, Any]:
        """Pauses opens and has the warden close every short, one order at a time; each close
        waits for the human at the signer."""
        paused = self.opens({"paused": True})
        if "error" in paused:
            return paused
        # Started by the warden's own round, on its own thread.
        self._guard.close_asked = True
        try:
            # So that a restarted warden takes it up again (`Beside`).
            self._tables.set_closing(True)
        except Exception:
            log.exception("the close-all could not be stored; it runs, but not past a restart")
        else:
            self._guard.close_stored = True
        return {"closing": True, "paused": True}

    # A remote strategy's host, which has no code to ask.

    def answer_defaults(self) -> None:
        """Answers each press with the platform's default commands, and shows only those."""
        self.panel({"panel": default_panel(self._guard.paused)})
        taken = self.presses({}).get("presses", [])
        for press in taken:
            p = Press(**press)
            self.answer({"request": p.request, "reply": {"text": self._default(p.command)}})
        if taken:
            self.panel({"panel": default_panel(self._guard.paused)})

    def _default(self, command: str) -> str:
        if command in (PAUSE, RESUME):
            done = self.opens({"paused": command == PAUSE})
            if "error" in done:
                return f"未能{DEFAULT_WORDS[command]}：数据库暂时无法访问，请稍后再按一次"
            return f"已{DEFAULT_WORDS[command]}"
        if command == CLOSE:
            if "error" in self.close_all({}):
                return "未能开始平仓：数据库暂时无法访问，请稍后再按一次"
            return "已暂停开仓，开始平仓；每笔平仓仍需你批准"
        return f"这个策略没有命令 {command}"


def _refused(detail: str) -> dict[str, Any]:
    return {"status": "refused", "detail": detail}


def _unavailable(e: Exception) -> dict[str, Any]:
    log.warning(f"commands: the main database did not answer: {e!r}")
    detail = f"the main database did not answer ({type(e).__name__})"
    return {"error": "unavailable", "detail": detail}
