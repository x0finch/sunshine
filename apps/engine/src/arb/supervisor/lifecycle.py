"""What runs of each strategy: the one state machine that starts and stops its processes.

The definition is `contracts/strategy_lifecycle.json`. Entering a state does what the contract
says it does, and nothing else in the supervisor starts or stops a strategy's processes. The
current state and every transition are stored (main database `strategy_lifecycle`, append-only
`strategy_transitions`); the console and MCP read them and derive nothing.

Each pass reads what happened (the guard's answer, a process's exit, its warden's heartbeat,
the clock) as at most one event per strategy, and fires it. An event the contract does not
list for the current state changes nothing. Table-driven rather than a state machine library:
the table is the contract both sides read, and the machine is a lookup in it.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Any, Literal, Protocol, cast

import psycopg

from arb.items.contracts import CONTRACTS
from arb.obs import zh
from arb.supervisor.strategies import Strategy

log = logging.getLogger(__name__)

State = Literal["draft", "starting", "running", "restarting", "stopping", "off"]
Event = Literal[
    "approved",
    "heartbeat",
    "exited",
    "key_refused",
    "beat_lost",
    "backoff_ended",
    "newer_approval",
    "supervisor_started",
    "withdrawn",
    "stopped",
]

CONTRACT: Mapping[str, Any] = json.loads((CONTRACTS / "strategy_lifecycle.json").read_text())
ON_ENTER: Mapping[str, str] = {s["id"]: s["on_enter"] for s in CONTRACT["states"]}
LABEL: Mapping[str, str] = {s["id"]: s["label"] for s in CONTRACT["states"]}
_BACKOFF = CONTRACT["backoff"]
FIRST_BACKOFF = timedelta(seconds=_BACKOFF["first_secs"])
MAX_BACKOFF = timedelta(seconds=_BACKOFF["max_secs"])
CRASH_WINDOW = timedelta(seconds=_BACKOFF["window_secs"])
BEAT_LOST = timedelta(seconds=CONTRACT["beat_lost_secs"])
# Where processes ran when the stored state says so.
_LIVE: frozenset[str] = frozenset({"starting", "running"})


@dataclass(frozen=True)
class Transition:
    to: State
    guard: str | None


def _table() -> dict[tuple[str, str], Transition]:
    table: dict[tuple[str, str], Transition] = {}
    for t in CONTRACT["transitions"]:
        for source in t["from"]:
            table[(source, t["event"])] = Transition(t["to"], t.get("guard"))
    return table


TRANSITIONS = _table()


@dataclass(frozen=True)
class Record:
    """A strategy's current state as stored. `version` and `registration` are what its
    processes were last started with."""

    strategy: str
    state: State
    entered_at: datetime
    version: str | None = None
    registration: str | None = None
    # When restarting ends.
    restart_at: datetime | None = None
    # Entries into restarting within the crash window, oldest first.
    attempts: tuple[datetime, ...] = ()


@dataclass(frozen=True)
class Moved:
    """One transition, appended to `strategy_transitions`."""

    strategy: str
    from_state: State
    to_state: State
    event: Event
    detail: str | None
    version: str | None
    at: datetime


class LifecycleTables(Protocol):
    def records(self) -> list[Record]: ...
    def save(self, record: Record, moved: Moved) -> None:
        """Replaces the current state and appends the transition, together."""
        ...


class Processes(Protocol):
    """A strategy's processes, as the launchers start and stop them."""

    def start(self, strategy: Strategy) -> None: ...
    def stop(self, strategy: str) -> None: ...
    def exited(self, strategy: str) -> str | None:
        """Which of its processes exited, and how; None while none has."""
        ...


class Beats(Protocol):
    def beats(self) -> Mapping[str, datetime]:
        """Each strategy's latest heartbeat (`strategy_reports.beat_at`)."""
        ...


class Lifecycle:
    def __init__(
        self,
        tables: LifecycleTables,
        processes: Processes,
        beats: Beats,
        now: Callable[[], datetime],
        alert: Callable[[str], None] = lambda _: None,
    ) -> None:
        self._tables = tables
        self._processes = processes
        self._beats = beats
        self._now = now
        self._alert = alert
        self._records: dict[str, Record] | None = None
        # Strategies whose stored state said processes ran when this supervisor started.
        self._booted: set[str] = set()

    def of(self, strategy: str) -> Record | None:
        return None if self._records is None else self._records.get(strategy)

    def tick(
        self,
        rows: Collection[Strategy],
        runs: Mapping[str, Strategy],
        key_refused: Collection[str] = (),
    ) -> None:
        """One pass: `rows` are the agent strategies, `runs` those the guard lets run."""
        if self._records is None:
            self._records = {r.strategy: r for r in self._tables.records()}
            self._booted = {s for s, r in self._records.items() if r.state in _LIVE}
        try:
            beats: Mapping[str, datetime] | None = self._beats.beats()
        except Exception:
            # Off the order path: without beats nothing moves on a heartbeat this pass.
            log.exception("heartbeats could not be read")
            beats = None
        for s in rows:
            if s.kind != "agent":
                continue
            # Nothing stored (contracts/strategy_lifecycle.json `first_state`): off only when a
            # version was approved once and does not run now. Kept in memory until it moves.
            off = s.approved_hash is not None and s.id not in runs
            record = self._records.setdefault(
                s.id, Record(s.id, "off" if off else "draft", self._now())
            )
            try:
                found = self._event(record, runs.get(s.id), beats, key_refused)
                self._booted.discard(s.id)
                if found is not None:
                    self.fire(record, found[0], found[1], runs.get(s.id))
            except Exception:
                # One strategy's failure never keeps the others from moving; it is tried
                # again next pass from what is stored.
                log.exception(f"{s.id}: lifecycle pass failed")

    def _event(
        self,
        r: Record,
        wanted: Strategy | None,
        beats: Mapping[str, datetime] | None,
        key_refused: Collection[str],
    ) -> tuple[Event, str | None] | None:
        """What happened to the strategy since the last pass, the most pressing first."""
        sid, state, now = r.strategy, r.state, self._now()
        if state == "stopping":
            # Stored mid-stop: the supervisor stopped, or the save of off failed, between
            # entering stopping and leaving it. Stop again (it is idempotent) and finish.
            self._processes.stop(sid)
            return "stopped", None
        if state in ("starting", "running", "restarting") and wanted is None:
            return "withdrawn", None
        if state in ("draft", "off"):
            return ("approved", None) if wanted is not None else None
        if state == "restarting":
            due = r.restart_at is None or now >= r.restart_at
            return ("backoff_ended", None) if due else None
        if sid in self._booted:
            return "supervisor_started", None
        assert wanted is not None
        if wanted.approved_registration != r.registration:
            return "newer_approval", wanted.approved_hash
        if sid in key_refused:
            return "key_refused", None
        exited = self._processes.exited(sid)
        if exited is not None:
            return "exited", exited
        if beats is None:
            return None
        beat = beats.get(sid)
        if state == "starting" and beat is not None and beat > r.entered_at:
            return "heartbeat", None
        if state == "running" and (beat is None or now - beat > BEAT_LOST):
            return "beat_lost", None if beat is None else f"last beat {beat.isoformat()}"
        return None

    def fire(
        self,
        record: Record,
        event: Event,
        detail: str | None,
        wanted: Strategy | None,
    ) -> bool:
        """Moves as the contract says; False, changing nothing, when it lists no move."""
        assert self._records is not None
        move = TRANSITIONS.get((record.state, event))
        if move is None or (move.guard == "runs" and wanted is None):
            return False
        now = self._now()
        sid = record.strategy
        nxt = replace(record, state=move.to, entered_at=now, restart_at=None)
        action = ON_ENTER[move.to]
        if action == "start":
            assert wanted is not None
            nxt = replace(
                nxt, version=wanted.approved_hash, registration=wanted.approved_registration
            )
        elif action == "back_off":
            attempts = (*(a for a in record.attempts if now - a < CRASH_WINDOW), now)
            wait = min(FIRST_BACKOFF * 2 ** (len(attempts) - 1), MAX_BACKOFF)
            nxt = replace(nxt, attempts=attempts, restart_at=now + wait)
        # Stored before it acts: what the console shows never runs ahead of what is stored.
        self._tables.save(nxt, Moved(sid, record.state, move.to, event, detail, nxt.version, now))
        self._records[sid] = nxt
        why = f"{event} ({detail})" if detail else event
        log.warning(f"{sid}: {record.state} -> {move.to} on {why}")
        if action == "start":
            assert wanted is not None
            self._processes.stop(sid)
            self._processes.start(wanted)
        elif action == "back_off":
            self._processes.stop(sid)
            assert nxt.restart_at is not None
            secs = int((nxt.restart_at - now).total_seconds())
            self._tell(zh.strategy_restarting(sid, event, detail, secs))
        elif action == "stop":
            self._processes.stop(sid)
            self.fire(nxt, "stopped", None, wanted)
        return True

    def _tell(self, text: str) -> None:
        try:
            self._alert(text)
        except Exception:
            log.exception("alert could not be queued")


class MemoryLifecycleTables:
    def __init__(self) -> None:
        self.current: dict[str, Record] = {}
        self.moves: list[Moved] = []

    def records(self) -> list[Record]:
        return list(self.current.values())

    def save(self, record: Record, moved: Moved) -> None:
        self.current[record.strategy] = record
        self.moves.append(moved)


class PgLifecycleTables:
    """The main database through the supervisor's account."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def records(self) -> list[Record]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT strategy, state, entered_at, version, registration, restart_at, attempts "
                "FROM strategy_lifecycle"
            ).fetchall()
        return [Record(r[0], cast(State, r[1]), r[2], r[3], r[4], r[5], tuple(r[6])) for r in rows]

    def save(self, record: Record, moved: Moved) -> None:
        with psycopg.connect(self._dsn) as conn, conn.transaction():
            conn.execute(
                "INSERT INTO strategy_lifecycle (strategy, state, entered_at, version, "
                "registration, restart_at, attempts) VALUES (%s, %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (strategy) DO UPDATE SET state=excluded.state, "
                "entered_at=excluded.entered_at, version=excluded.version, "
                "registration=excluded.registration, restart_at=excluded.restart_at, "
                "attempts=excluded.attempts",
                (
                    record.strategy,
                    record.state,
                    record.entered_at,
                    record.version,
                    record.registration,
                    record.restart_at,
                    list(record.attempts),
                ),
            )
            conn.execute(
                "INSERT INTO strategy_transitions (strategy, from_state, to_state, event, "
                "detail, version, at) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (
                    moved.strategy,
                    moved.from_state,
                    moved.to_state,
                    moved.event,
                    moved.detail,
                    moved.version,
                    moved.at,
                ),
            )


class PgBeats:
    """Each warden's heartbeat, read as the supervisor."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def beats(self) -> dict[str, datetime]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT strategy, beat_at FROM strategy_reports WHERE beat_at IS NOT NULL"
            ).fetchall()
        return {r[0]: r[1] for r in rows}
