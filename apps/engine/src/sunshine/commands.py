"""A strategy's commands and report, and the platform's default commands (#86, #92).

A strategy extends the platform with commands in Telegram's shape: a command (`name`,
`description`) with inline buttons (`text`, `data`, Telegram's `callback_data`). A human
presses one on the console and approves the press with a passkey; after a 10-second hold in
which it can be undone, the press reaches the strategy's `on_command`, which may place orders
(each still waits for the human at the signer) and answers with a text, a new set of buttons
for the same command, or both. The declaration is channel-neutral: Telegram can render the
same one later without a change to the strategy.

A strategy opts in with up to three methods, each called on its node's thread:

    def commands(self) -> list[Command]: ...          # its own, after the defaults
    def on_command(self, command: str, data: str | None) -> Reply | str | None: ...
    def report(self) -> dict[str, Any]: ...           # what it holds, earns and decides next

`report()` returns a report in the shape of contracts/schemas/report.schema.json, every text in
Chinese and every time in UTC (`utc`). The platform asks for one after the strategy starts,
after each press it answered, and when a human presses 刷新 on the run page; it keeps the last
good one and refuses one that breaks the schema or its caps. The report is the strategy's own
word: the platform reads nothing of the venue to show beside it.

Pause, resume and close (暂停开仓, 恢复开仓, 立刻平仓) are the platform's default commands,
which every strategy inherits: pause keeps the strategy's opens from leaving its warden, resume
lets them go again, and close pauses opens and has the warden buy back every short, one order
at a time, each approved by the human. A strategy overrides one by declaring a command of the
same name in `commands()`: its `on_command` then answers it, and `pause_opens` and
`close_all` are here for it to use.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from nautilus_trader.common import DataActor, DataActorConfig

from sunshine.wire import WireError, ask

log = logging.getLogger(__name__)

__all__ = [
    "CLOSE",
    "PAUSE",
    "RESUME",
    "Button",
    "Command",
    "Commands",
    "Reply",
    "Status",
    "close_all",
    "opens_paused",
    "pause_opens",
    "utc",
]

PAUSE, RESUME, CLOSE = "pause", "resume", "close"
EVERY = timedelta(seconds=2)
ANSWER_SECS = 5.0


@dataclass(frozen=True)
class Button:
    """One inline button: what it says and the data its press hands to `on_command`."""

    text: str
    data: str


@dataclass(frozen=True)
class Command:
    """A command; with buttons, `current` is the data of the one in force."""

    name: str
    description: str
    buttons: Sequence[Sequence[Button]] = ()
    current: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"command": self.name, "description": self.description}
        if self.buttons:
            out["inline_keyboard"] = _keyboard(self.buttons)
        if self.current is not None:
            out["current"] = self.current
        return out


@dataclass(frozen=True)
class Reply:
    """A callback's answer: a text, a new set of buttons for the same command, or both."""

    text: str | None = None
    buttons: Sequence[Sequence[Button]] | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.text:
            out["text"] = self.text[:500]
        if self.buttons:
            out["inline_keyboard"] = _keyboard(self.buttons)
        return out


@dataclass(frozen=True)
class Status:
    """A status line, from before strategies reported themselves (#92). Kept because a bundle
    approved then imports it, and a platform upgrade must never stop an approved strategy
    starting; the platform no longer shows these lines, so `status_lines` is not called."""

    label: str
    text: str | None = None
    at: datetime | None = None


def utc(at: datetime) -> str:
    """A time as a report writes it: UTC, whole seconds."""
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _keyboard(rows: Sequence[Sequence[Button]]) -> list[list[dict[str, str]]]:
    return [[{"text": b.text, "callback_data": b.data} for b in row] for row in rows]


def _socket() -> str:
    return str(Path(os.environ.get("HOSTED_SANDBOX", "/sandbox")) / "sock" / "orders.sock")


Ask = Callable[[dict[str, Any]], Any]


def _default_ask(message: dict[str, Any]) -> Any:
    return ask(_socket(), message, ANSWER_SECS)


def _asked(answer: Any) -> dict[str, Any]:
    if not isinstance(answer, dict) or "error" in answer or answer.get("status") == "refused":
        detail = answer.get("detail") if isinstance(answer, dict) else None
        raise RuntimeError(str(detail or "the warden refused"))
    return answer


def pause_opens(paused: bool, asker: Ask = _default_ask) -> bool:
    """Keep the strategy's opens from leaving its warden (True) or let them go (False);
    closes and cancels always go. Returns the pause now in force; raises when not set."""
    return bool(_asked(asker({"op": "opens", "paused": paused}))["paused"])


def opens_paused(asker: Ask = _default_ask) -> bool:
    """Whether the strategy's opens are paused; raises when the warden cannot tell."""
    return bool(_asked(asker({"op": "opens"}))["paused"])


def close_all(asker: Ask = _default_ask) -> None:
    """Pause opens and have the warden buy back every short the venue shows, one order at a
    time, each at the ask and approved by the human at the signer."""
    _asked(asker({"op": "close_all"}))


DEFAULT_WORDS = {PAUSE: "暂停开仓", RESUME: "恢复开仓", CLOSE: "立刻平仓"}


@dataclass
class Commands:
    """The strategy's side of its commands: declares its panel and answers each press.

    `tick` is called on the node's thread (the `Panel` actor's timer), so a callback may use
    the strategy as in any of its handlers.
    """

    strategy: Any
    asker: Ask = _default_ask
    paused: bool = False
    _declared: dict[str, Any] | None = field(default=None, repr=False)
    _reported: bool = field(default=False, repr=False)

    def tick(self) -> None:
        try:
            taken = _asked(self.asker({"op": "presses"}))
        except (OSError, WireError, RuntimeError) as e:
            # The warden restarting, or the main database down: the presses wait there.
            log.warning(f"commands: presses not read: {e}")
            taken = None
        due = not self._reported
        if taken is not None:
            self.paused = bool(taken.get("paused"))
            presses = taken.get("presses", [])
            for press in presses:
                self._answer(press["request"], press["command"], press.get("data"))
            due = due or bool(presses) or bool(taken.get("report"))
        self._declare()
        if due:
            self._report()

    def panel(self) -> dict[str, Any]:
        """The declaration: the defaults, as the strategy kept or overrode them, then its own
        commands."""
        own = self._call("commands") or []
        named = {c.name: c for c in own}
        toggle = [named[n] for n in (PAUSE, RESUME) if n in named]
        if not toggle:
            toggle = [_default(RESUME if self.paused else PAUSE)]
        defaults = [*toggle, named.get(CLOSE) or _default(CLOSE)]
        mine = [c for c in own if c.name not in DEFAULT_WORDS]
        return {
            "defaults": [c.to_json() for c in defaults],
            "commands": [c.to_json() for c in mine],
        }

    def _declare(self) -> None:
        try:
            panel = self.panel()
            if panel != self._declared:
                _asked(self.asker({"op": "panel", "panel": panel}))
                self._declared = panel
        except Exception as e:
            log.warning(f"commands: panel not declared: {e!r}")

    def _report(self) -> None:
        if not callable(getattr(self.strategy, "report", None)):
            self._reported = True
            return
        try:
            report = self._call("report")
        except Exception:
            # The warden keeps the last good report; the next press or 刷新 asks again.
            log.exception("report: the callback failed")
            self._reported = True
            return
        try:
            answer = self.asker({"op": "report", "report": report})
        except (OSError, WireError) as e:
            # The warden restarting: asked again on the next tick.
            log.warning(f"commands: report not stored: {e}")
            return
        self._reported = True
        if isinstance(answer, dict) and answer.get("status") == "refused":
            log.warning(f"report refused, the last good one stays: {answer.get('detail')}")
        elif not isinstance(answer, dict) or "error" in answer:
            log.warning(f"commands: report not stored: {answer!r}")

    def _answer(self, request: str, command: str, data: str | None) -> None:
        try:
            reply = self._reply(command, data)
        except Exception as e:
            log.exception(f"command {command}: the callback failed")
            reply = Reply(f"命令出错：{type(e).__name__}")
        try:
            _asked(self.asker({"op": "answer", "request": request, "reply": reply.to_json()}))
        except Exception as e:
            log.warning(f"command {command}: answer not stored: {e!r}")

    def _reply(self, command: str, data: str | None) -> Reply:
        own = {c.name for c in self._call("commands") or []}
        handler = getattr(self.strategy, "on_command", None)
        if command in own and handler is not None:
            return _as_reply(handler(command, data))
        if command in (PAUSE, RESUME):
            self.paused = pause_opens(command == PAUSE, self.asker)
            return Reply(f"已{DEFAULT_WORDS[command]}")
        if command == CLOSE:
            close_all(self.asker)
            self.paused = True
            return Reply("已暂停开仓，开始平仓；每笔平仓仍需你批准")
        return Reply(f"这个策略没有命令 {command}")

    def _call(self, name: str) -> Any:
        method = getattr(self.strategy, name, None)
        return method() if callable(method) else None


def _default(name: str) -> Command:
    return Command(name, DEFAULT_WORDS[name])


def _as_reply(value: object) -> Reply:
    if isinstance(value, Reply):
        return value
    if isinstance(value, str):
        return Reply(value)
    return Reply("已收到")


class Panel(DataActor):
    """Runs `Commands.tick` every few seconds on the strategy's node."""

    # The native base takes at most its config when it is created; the rest is set in __init__.
    def __new__(cls, *_args: Any) -> Panel:
        return super().__new__(cls)

    def __init__(self, commands: Commands) -> None:
        super().__init__(DataActorConfig())
        self._commands = commands

    def on_start(self) -> None:
        self.clock.set_timer("platform-commands", EVERY, callback=self.tick)

    def tick(self, _event: object = None) -> None:
        self._commands.tick()
