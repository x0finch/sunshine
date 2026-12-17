"""What a strategy's warden keeps in the main database beside the order path.

One object per warden, opened for its own strategy: every row it reads or writes is that
strategy's. A failure here never reaches an order: the warden reports it and goes on.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, NamedTuple, Protocol

import psycopg


class Press(NamedTuple):
    """A human's press of one of the strategy's commands, verified and held by the supervisor."""

    request: str
    command: str
    data: str | None


class WardenTables(Protocol):
    def recall(self, key: str) -> str | None: ...
    def remember(self, key: str, value: str | None) -> None: ...
    def keys(self) -> int: ...
    def paused(self) -> bool:
        """Whether the strategy's pause command holds its opens."""
        ...

    def set_paused(self, paused: bool) -> None: ...

    def closing(self) -> bool:
        """Whether a close-all asked of the strategy has not finished; it implies the pause."""
        ...

    def set_closing(self, closing: bool) -> None: ...

    def publish_panel(self, panel: dict[str, Any]) -> None:
        """What the strategy's run page shows of its commands."""
        ...

    def publish_report(self, report: dict[str, Any], made_at: datetime) -> None:
        """The strategy's latest good report, with when it was made."""
        ...

    def keep_report(self, report: dict[str, Any], made_at: datetime, drop_before: datetime) -> None:
        """Appends an accepted report to the strategy's history and drops what is older than
        `drop_before`."""
        ...

    def beat(self, at: datetime) -> None:
        """The warden is alive; the console reads this as the strategy's heartbeat."""
        ...

    def refresh_asked(self) -> datetime | None:
        """When a human last asked for a new report."""
        ...

    def take_presses(self) -> list[Press]:
        """Each press not yet taken, oldest first; marks them taken."""
        ...

    def answer(self, request: str, reply: dict[str, Any]) -> None:
        """The code's answer to a press it took; the first answer stays."""
        ...

    def end_unanswered(self, reply: dict[str, Any]) -> list[str]:
        """Answers every press taken but never answered with `reply`; the requests it ended."""
        ...

    def end_untaken(self, reply: dict[str, Any], before: datetime) -> list[str]:
        """Answers every press not taken and pressed before `before` with `reply`, marking it
        taken so that it never reaches the code; the requests it ended."""
        ...


class PgWardenTables:
    def __init__(self, dsn: str, strategy: str, connect_timeout_secs: int = 5) -> None:
        self._dsn = dsn
        self._strategy = strategy
        self._timeout = connect_timeout_secs

    def _run(self, sql: str, args: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            cursor = conn.execute(sql.encode(), args)
            return cursor.fetchall() if cursor.description else []

    def recall(self, key: str) -> str | None:
        rows = self._run(
            "SELECT value FROM strategy_state WHERE strategy = %s AND key = %s",
            (self._strategy, key),
        )
        return str(rows[0][0]) if rows else None

    def remember(self, key: str, value: str | None) -> None:
        if value is None:
            self._run(
                "DELETE FROM strategy_state WHERE strategy = %s AND key = %s",
                (self._strategy, key),
            )
            return
        self._run(
            "INSERT INTO strategy_state (strategy, key, value) VALUES (%s, %s, %s) "
            "ON CONFLICT (strategy, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
            (self._strategy, key, value),
        )

    def keys(self) -> int:
        rows = self._run(
            "SELECT count(*) FROM strategy_state WHERE strategy = %s", (self._strategy,)
        )
        return int(rows[0][0])

    def paused(self) -> bool:
        rows = self._run("SELECT 1 FROM strategy_pause WHERE strategy = %s", (self._strategy,))
        return bool(rows)

    def set_paused(self, paused: bool) -> None:
        if paused:
            self._run(
                "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                (self._strategy,),
            )
        else:
            self._run("DELETE FROM strategy_pause WHERE strategy = %s", (self._strategy,))

    def closing(self) -> bool:
        rows = self._run(
            "SELECT 1 FROM strategy_pause WHERE strategy = %s AND closing_since IS NOT NULL",
            (self._strategy,),
        )
        return bool(rows)

    def set_closing(self, closing: bool) -> None:
        if closing:
            self._run(
                "INSERT INTO strategy_pause (strategy, closing_since) VALUES (%s, now()) "
                "ON CONFLICT (strategy) DO UPDATE SET closing_since = EXCLUDED.closing_since",
                (self._strategy,),
            )
        else:
            self._run(
                "UPDATE strategy_pause SET closing_since = NULL WHERE strategy = %s",
                (self._strategy,),
            )

    def publish_panel(self, panel: dict[str, Any]) -> None:
        self._run(
            "INSERT INTO strategy_panels (strategy, panel) VALUES (%s, %s) "
            "ON CONFLICT (strategy) DO UPDATE SET panel = EXCLUDED.panel, updated_at = now()",
            (self._strategy, json.dumps(panel)),
        )

    def take_presses(self) -> list[Press]:
        rows = self._run(
            "UPDATE strategy_commands SET taken_at = now() "
            "WHERE strategy = %s AND taken_at IS NULL RETURNING pos, request, command, data",
            (self._strategy,),
        )
        rows.sort(key=lambda r: int(r[0]))
        return [Press(str(r[1]), str(r[2]), None if r[3] is None else str(r[3])) for r in rows]

    def answer(self, request: str, reply: dict[str, Any]) -> None:
        self._run(
            "UPDATE strategy_commands SET reply = %s, answered_at = now() "
            "WHERE strategy = %s AND request = %s AND reply IS NULL",
            (json.dumps(reply), self._strategy, request),
        )

    def end_unanswered(self, reply: dict[str, Any]) -> list[str]:
        rows = self._run(
            "UPDATE strategy_commands SET reply = %s, answered_at = now() "
            "WHERE strategy = %s AND taken_at IS NOT NULL AND reply IS NULL RETURNING request",
            (json.dumps(reply), self._strategy),
        )
        return [str(r[0]) for r in rows]

    def end_untaken(self, reply: dict[str, Any], before: datetime) -> list[str]:
        rows = self._run(
            "UPDATE strategy_commands SET taken_at = now(), reply = %s, answered_at = now() "
            "WHERE strategy = %s AND taken_at IS NULL AND pressed_at < %s RETURNING request",
            (json.dumps(reply), self._strategy, before),
        )
        return [str(r[0]) for r in rows]

    def publish_report(self, report: dict[str, Any], made_at: datetime) -> None:
        self._run(
            "INSERT INTO strategy_reports (strategy, report, made_at) VALUES (%s, %s, %s) "
            "ON CONFLICT (strategy) DO UPDATE SET report = EXCLUDED.report, "
            "made_at = EXCLUDED.made_at",
            (self._strategy, json.dumps(report), made_at),
        )

    def keep_report(self, report: dict[str, Any], made_at: datetime, drop_before: datetime) -> None:
        self._run(
            "INSERT INTO strategy_report_history (strategy, made_at, report) VALUES (%s, %s, %s) "
            "ON CONFLICT (strategy, made_at) DO NOTHING",
            (self._strategy, made_at, json.dumps(report)),
        )
        self._run(
            "DELETE FROM strategy_report_history WHERE strategy = %s AND made_at < %s",
            (self._strategy, drop_before),
        )

    def beat(self, at: datetime) -> None:
        self._run(
            "INSERT INTO strategy_reports (strategy, beat_at) VALUES (%s, %s) "
            "ON CONFLICT (strategy) DO UPDATE SET beat_at = EXCLUDED.beat_at",
            (self._strategy, at),
        )

    def refresh_asked(self) -> datetime | None:
        rows = self._run(
            "SELECT refresh_asked_at FROM strategy_reports WHERE strategy = %s",
            (self._strategy,),
        )
        return rows[0][0] if rows else None


@dataclass
class MemoryWardenTables:
    """For a warden without a main database, and for the tests: nothing survives it."""

    state: dict[str, str] = field(default_factory=dict)
    presses: list[Press] = field(default_factory=list)
    taken: list[str] = field(default_factory=list)
    # When each press in `presses` was pressed; one not named here was pressed just now.
    pressed_at: dict[str, datetime] = field(default_factory=dict)
    answers: dict[str, dict[str, Any]] = field(default_factory=dict)
    panel: dict[str, Any] | None = None
    report: dict[str, Any] | None = None
    made_at: datetime | None = None
    history: dict[datetime, dict[str, Any]] = field(default_factory=dict)
    beat_at: datetime | None = None
    asked_at: datetime | None = None
    pause: bool = False
    close: bool = False
    down: bool = False

    def _check(self) -> None:
        if self.down:
            raise ConnectionError("main database is down")

    def recall(self, key: str) -> str | None:
        self._check()
        return self.state.get(key)

    def remember(self, key: str, value: str | None) -> None:
        self._check()
        if value is None:
            self.state.pop(key, None)
        else:
            self.state[key] = value

    def keys(self) -> int:
        self._check()
        return len(self.state)

    def paused(self) -> bool:
        self._check()
        return self.pause

    def set_paused(self, paused: bool) -> None:
        self._check()
        self.pause = paused
        if not paused:
            self.close = False

    def closing(self) -> bool:
        self._check()
        return self.close

    def set_closing(self, closing: bool) -> None:
        self._check()
        if closing:
            self.pause = True
        self.close = closing

    def publish_panel(self, panel: dict[str, Any]) -> None:
        self._check()
        self.panel = panel

    def take_presses(self) -> list[Press]:
        self._check()
        taken, self.presses = self.presses, []
        self.taken += [p.request for p in taken]
        return taken

    def answer(self, request: str, reply: dict[str, Any]) -> None:
        self._check()
        self.answers.setdefault(request, reply)

    def end_unanswered(self, reply: dict[str, Any]) -> list[str]:
        self._check()
        ended = [r for r in self.taken if r not in self.answers]
        for request in ended:
            self.answers[request] = reply
        return ended

    def end_untaken(self, reply: dict[str, Any], before: datetime) -> list[str]:
        self._check()
        old = [p for p in self.presses if p.request in self.pressed_at]
        ended = [p.request for p in old if self.pressed_at[p.request] < before]
        self.presses = [p for p in self.presses if p.request not in ended]
        for request in ended:
            self.answers[request] = reply
        return ended

    def publish_report(self, report: dict[str, Any], made_at: datetime) -> None:
        self._check()
        self.report, self.made_at = report, made_at

    def keep_report(self, report: dict[str, Any], made_at: datetime, drop_before: datetime) -> None:
        self._check()
        self.history.setdefault(made_at, report)
        self.history = {at: r for at, r in self.history.items() if at >= drop_before}

    def beat(self, at: datetime) -> None:
        self._check()
        self.beat_at = at

    def refresh_asked(self) -> datetime | None:
        self._check()
        return self.asked_at
