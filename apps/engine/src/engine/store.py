"""The engine's own storage. A state, its history and the report of both are one transaction."""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from engine.machine import Machines

log = logging.getLogger("engine.store")

SCHEMA = """
CREATE TABLE IF NOT EXISTS things (
  machine TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (machine, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS things_state ON things (machine, state);
CREATE TABLE IF NOT EXISTS history (
  machine TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
  from_state TEXT NOT NULL, to_state TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (machine, id, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS packages (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, package TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  rev INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, kind TEXT NOT NULL,
  id TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_id ON outbox (kind, id);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
"""
# A later report of one of these replaces an earlier one still waiting to be sent.
REPLACED = frozenset({"order", "strategy", "version", "notice", "engine"})


def iso(at: datetime) -> str:
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.") + f"{at.microsecond // 1000:03d}Z"


@dataclass
class Thing:
    machine: str
    id: str
    state: str
    data: dict[str, Any]


class Store:
    def __init__(self, path: Path, machines: Machines, now: Callable[[], datetime]) -> None:
        self.machines = machines
        self.now = now
        # One connection used from the engine's one thread; every write is on disk before the
        # effect it stands for.
        self._db = sqlite3.connect(path, isolation_level=None)
        self._db.execute("PRAGMA journal_mode = WAL")
        self._db.execute("PRAGMA synchronous = FULL")
        self._db.executescript(SCHEMA)
        self._deep = 0

    def close(self) -> None:
        self._db.close()

    @contextmanager
    def tx(self) -> Iterator[None]:
        if self._deep:
            yield
            return
        self._db.execute("BEGIN IMMEDIATE")
        self._deep = 1
        try:
            yield
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        else:
            self._db.execute("COMMIT")
        finally:
            self._deep = 0

    def get(self, machine: str, id: str) -> Thing | None:
        row = self._db.execute(
            "SELECT state, data FROM things WHERE machine = ? AND id = ?", (machine, id)
        ).fetchone()
        return None if row is None else Thing(machine, id, row[0], json.loads(row[1]))

    def all(self, machine: str, *states: str) -> list[Thing]:
        where = f" AND state IN ({','.join('?' * len(states))})" if states else ""
        rows = self._db.execute(
            f"SELECT id, state, data FROM things WHERE machine = ?{where} ORDER BY id",
            (machine, *states),
        )
        return [Thing(machine, r[0], r[1], json.loads(r[2])) for r in rows]

    def create(self, machine: str, id: str, data: Mapping[str, Any]) -> Thing:
        thing = Thing(machine, id, self.machines.initial(machine), dict(data))
        self._db.execute(
            "INSERT INTO things VALUES (?, ?, ?, ?)", (machine, id, thing.state, _text(data))
        )
        return thing

    def save(self, thing: Thing) -> None:
        """Stores a thing's data; its state changes only through `move`."""
        self._db.execute(
            "UPDATE things SET data = ? WHERE machine = ? AND id = ?",
            (_text(thing.data), thing.machine, thing.id),
        )

    def move(
        self, thing: Thing, event: str, guards: Mapping[str, bool] | None = None, **changes: Any
    ) -> tuple[str, ...] | None:
        """Stores the next state, `changes` to the data and the line of history together, then
        returns the effects to run. None when the event changes nothing."""
        # Read again: another task may have moved it while the caller waited for something.
        row = self._db.execute(
            "SELECT state, data FROM things WHERE machine = ? AND id = ?",
            (thing.machine, thing.id),
        ).fetchone()
        thing.state, thing.data = row[0], json.loads(row[1])
        step = self.machines.step(thing.machine, thing.state, event, guards)
        if step is None:
            log.info("ignored %s of %s %s in %s", event, thing.machine, thing.id, thing.state)
            return None
        before = thing.state
        with self.tx():
            thing.state = step.state
            thing.data.update(changes)
            self._db.execute(
                "UPDATE things SET state = ?, data = ? WHERE machine = ? AND id = ?",
                (thing.state, _text(thing.data), thing.machine, thing.id),
            )
            if before != thing.state:
                self.record(thing.machine, thing.id, event, before, thing.state)
        return step.effects

    def record(self, machine: str, id: str, event: str, before: str, after: str) -> None:
        at = iso(self.now())
        with self.tx():
            seq = self._db.execute(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM history WHERE machine = ? AND id = ?",
                (machine, id),
            ).fetchone()[0]
            self._db.execute(
                "INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, ?)",
                (machine, id, seq, event, before, after, at),
            )
            line = {"machine": machine, "id": id, "seq": seq, "event": event}
            self.report("transition", {**line, "from": before, "to": after, "at": at})

    def history(self, machine: str, id: str) -> list[tuple[str, str]]:
        rows = self._db.execute(
            "SELECT event, to_state FROM history WHERE machine = ? AND id = ? ORDER BY seq",
            (machine, id),
        )
        return [(r[0], r[1]) for r in rows]

    def next(self, name: str) -> int:
        row = self._db.execute(
            "INSERT INTO counters VALUES (?, 1001) "
            "ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value",
            (name,),
        ).fetchone()
        return int(row[0])

    # What the frontend is told.

    def report(self, kind: str, data: Mapping[str, Any]) -> None:
        id = str(data.get("id", ""))
        with self.tx():
            if kind in REPLACED:
                self._db.execute(
                    "DELETE FROM outbox WHERE kind = ? AND id = ? AND state = 'buffered'",
                    (kind, id),
                )
            self._db.execute(
                "INSERT INTO outbox (state, kind, id, data) VALUES (?, ?, ?, ?)",
                (self.machines.initial("upload"), kind, id, _text(data)),
            )

    def uploads(self, event: str) -> None:
        """Moves every report the event concerns; one that is stored at the frontend goes."""
        states = [r[0] for r in self._db.execute("SELECT DISTINCT state FROM outbox")]
        for state in states:
            step = self.machines.step("upload", state, event)
            if step is None:
                continue
            if "delete_local_copy" in step.effects:
                self._db.execute("DELETE FROM outbox WHERE state = ?", (state,))
            else:
                self._db.execute("UPDATE outbox SET state = ? WHERE state = ?", (step.state, state))

    def take_uploads(self, count: int, size: int) -> list[dict[str, Any]]:
        """The oldest reports, at most this many and this large, now on their way."""
        out: list[dict[str, Any]] = []
        with self.tx():
            rows = self._db.execute(
                "SELECT rev, kind, data FROM outbox WHERE state = 'buffered' ORDER BY rev LIMIT ?",
                (count,),
            ).fetchall()
            step = self.machines.step("upload", "buffered", "LINK_UP")
            assert step is not None
            for rev, kind, data in rows:
                size -= len(data)
                if size < 0 and out:
                    break
                out.append({"rev": rev, "kind": kind, "data": json.loads(data)})
                self._db.execute("UPDATE outbox SET state = ? WHERE rev = ?", (step.state, rev))
        return out

    def waiting_uploads(self) -> int:
        return int(self._db.execute("SELECT COUNT(*) FROM outbox").fetchone()[0])

    # Submitted packages, which never change.

    def add_package(self, p: Mapping[str, Any]) -> bool:
        cursor = self._db.execute(
            "INSERT OR IGNORE INTO packages VALUES (?, ?, ?, ?)",
            (p["seq"], p["id"], p["package"], _text(p)),
        )
        return cursor.rowcount > 0

    def package(self, id: str) -> dict[str, Any] | None:
        row = self._db.execute("SELECT data FROM packages WHERE id = ?", (id,)).fetchone()
        return None if row is None else json.loads(row[0])

    def versions_of(self, package: str) -> list[str]:
        rows = self._db.execute(
            "SELECT id FROM packages WHERE package = ? ORDER BY seq", (package,)
        )
        return [r[0] for r in rows]

    def last_package(self) -> int:
        return int(self._db.execute("SELECT COALESCE(MAX(seq), 0) FROM packages").fetchone()[0])


def _text(data: Mapping[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))
