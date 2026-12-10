"""Starts one process per live strategy, restarts it with backoff, halts it when it keeps dying.

Written here rather than taken from supervisord or systemd: those read each child's
environment from a config file on disk, and the read-only keys must exist only in memory.
"""

from __future__ import annotations

import logging
import subprocess
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Protocol

from arb.obs import zh

log = logging.getLogger(__name__)

FIRST_BACKOFF = timedelta(seconds=5)
MAX_BACKOFF = timedelta(minutes=5)
# This many exits inside the window halt the strategy until a human resumes it.
CRASH_LIMIT = 5
CRASH_WINDOW = timedelta(minutes=30)
# Variables only the supervisor may hold; a child never inherits them.
PRIVATE_ENV = (
    "SUPERVISOR_MASTER_KEY",
    "SUPERVISOR_INTAKE_KEY",
    "SUPERVISOR_DATABASE_URL",
    "ITEM_STORE_SUPERVISOR_URL",
    "APPROVAL_PASSKEY",
)


class Process(Protocol):
    def poll(self) -> int | None: ...
    def terminate(self) -> None: ...
    def wait(self, timeout: float | None = None) -> int: ...


Spawn = Callable[[Sequence[str], Mapping[str, str]], Process]


def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> Process:
    return subprocess.Popen(list(cmd), env=dict(env))


class Halts(Protocol):
    def halted(self, strategy: str) -> bool: ...
    def halt(self, strategy: str, reason: str) -> None: ...


@dataclass
class Child:
    name: str
    cmd: Sequence[str]
    env: Callable[[], Mapping[str, str] | None]
    # The strategy a halt applies to; several children can serve one strategy.
    strategy: str = ""
    spawn: Spawn | None = None
    process: Process | None = None
    exits: list[datetime] = field(default_factory=list)
    next_start: datetime | None = None
    halted: bool = False


# A child runs as an unprivileged user while the supervisor's HOME is root's, which that user
# cannot read. libpq looks for a client certificate under HOME on every TLS connection and
# fails on "Permission denied", though it skips a file that is not there.
CHILD_HOME = "/nonexistent"


def child_env(base: Mapping[str, str], extra: Mapping[str, str]) -> dict[str, str]:
    env = {k: v for k, v in base.items() if k not in PRIVATE_ENV}
    env["HOME"] = CHILD_HOME
    env.update(extra)
    return env


class Supervisor:
    def __init__(
        self,
        halts: Halts,
        now: Callable[[], datetime],
        spawn_: Spawn = spawn,
        alert: Callable[[str], None] = lambda _: None,
    ) -> None:
        self._halts = halts
        self._now = now
        self._spawn = spawn_
        # A message for the operator's chat; off the order path, never raises here.
        self._alert = alert
        self.children: dict[str, Child] = {}

    def add(
        self,
        name: str,
        cmd: Sequence[str],
        env: Callable[[], Mapping[str, str] | None],
        strategy: str | None = None,
        spawn_: Spawn | None = None,
    ) -> None:
        """`env` is read at every start; None means the child cannot start yet (no key)."""
        self.children[name] = Child(name, cmd, env, strategy or name, spawn_)

    def of(self, strategy: str) -> list[str]:
        """Every child serving a strategy."""
        return [c.name for c in self.children.values() if c.strategy == strategy]

    def remove(self, name: str) -> None:
        """Stop a child for good: its strategy was taken off or its configuration changed."""
        child = self.children.pop(name, None)
        if child is not None and child.process is not None:
            self._stop(child)
            log.info(f"stopped {name}")

    def restart(self, name: str) -> None:
        """After a key change: stop the child; the next tick starts it with the new key."""
        child = self.children.get(name)
        if child is None or child.process is None:
            return
        self._stop(child)
        child.next_start = None

    def _stop(self, child: Child) -> None:
        assert child.process is not None
        child.process.terminate()
        try:
            child.process.wait(timeout=60)
        except subprocess.TimeoutExpired:
            log.error(f"{child.name} did not stop within 60 s")
        child.process = None

    def tick(self) -> None:
        now = self._now()
        for child in self.children.values():
            if child.process is not None:
                code = child.process.poll()
                if code is None:
                    continue
                child.process = None
                child.exits = [t for t in child.exits if now - t < CRASH_WINDOW] + [now]
                if len(child.exits) >= CRASH_LIMIT:
                    child.halted = True
                    self._halts.halt(
                        child.strategy, f"exited {len(child.exits)} times in {CRASH_WINDOW}"
                    )
                    log.error(f"{child.name} halted after repeated exits; not restarting")
                    self._tell(zh.child_halted(child.name, len(child.exits), child.strategy))
                    continue
                backoff = min(FIRST_BACKOFF * 2 ** (len(child.exits) - 1), MAX_BACKOFF)
                child.next_start = now + backoff
                log.error(f"{child.name} exited with {code}; restarting in {backoff}")
                self._tell(zh.child_restarting(child.name, code, int(backoff.total_seconds())))
            if child.halted:
                # A strategy halted for any other reason keeps running so it can still watch
                # its positions; one halted for crashing waits for a human's resume.
                if self._halts.halted(child.strategy):
                    continue
                child.halted, child.exits = False, []
            if child.next_start is not None and now < child.next_start:
                continue
            env = child.env()
            if env is None:
                continue
            child.process = (child.spawn or self._spawn)(child.cmd, env)
            child.next_start = None
            log.info(f"started {child.name}")

    def _tell(self, text: str) -> None:
        try:
            self._alert(text)
        except Exception:
            log.exception("alert could not be queued")

    def stop_all(self) -> None:
        for child in self.children.values():
            if child.process is not None:
                self._stop(child)
