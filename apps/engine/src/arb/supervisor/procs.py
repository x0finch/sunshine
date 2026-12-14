"""Starts a strategy's processes and reports when one exits; it never restarts one itself.

Whether a strategy's processes run, stop or restart is decided by its lifecycle
(`arb.supervisor.lifecycle`). Written here rather than taken from supervisord or systemd: those
read each child's environment from a config file on disk, and the read-only keys must exist
only in memory.
"""

from __future__ import annotations

import logging
import subprocess
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Protocol

log = logging.getLogger(__name__)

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
    def kill(self) -> None: ...
    def wait(self, timeout: float | None = None) -> int: ...


Spawn = Callable[[Sequence[str], Mapping[str, str]], Process]


def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> Process:
    return subprocess.Popen(list(cmd), env=dict(env))


@dataclass
class Child:
    name: str
    cmd: Sequence[str]
    env: Callable[[], Mapping[str, str] | None]
    # The strategy the child serves; several children can serve one strategy.
    strategy: str = ""
    spawn: Spawn | None = None
    process: Process | None = None
    # Its exit code once it exited; it is not started again.
    exit_code: int | None = None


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
    def __init__(self, spawn_: Spawn = spawn) -> None:
        self._spawn = spawn_
        self.children: dict[str, Child] = {}

    def add(
        self,
        name: str,
        cmd: Sequence[str],
        env: Callable[[], Mapping[str, str] | None],
        strategy: str | None = None,
        spawn_: Spawn | None = None,
    ) -> None:
        """`env` is read until the child starts; None means it cannot start yet (no key)."""
        self.children[name] = Child(name, cmd, env, strategy or name, spawn_)

    def of(self, strategy: str) -> list[str]:
        """Every child serving a strategy."""
        return [c.name for c in self.children.values() if c.strategy == strategy]

    def exited(self, strategy: str) -> str | None:
        """Which of the strategy's children exited, with its code; None while none has."""
        for c in self.children.values():
            if c.strategy == strategy and c.exit_code is not None:
                return f"{c.name} exited with {c.exit_code}"
        return None

    def remove(self, name: str) -> None:
        """Stop a child for good."""
        child = self.children.pop(name, None)
        if child is not None and child.process is not None:
            self._stop(child)
            log.info(f"stopped {name}")

    def _stop(self, child: Child) -> None:
        assert child.process is not None
        child.process.terminate()
        try:
            child.process.wait(timeout=60)
        except subprocess.TimeoutExpired:
            # Forgotten while still running, it would run beside the process its strategy is
            # started with next: once it ignored the request to stop, it is killed.
            log.error(f"{child.name} did not stop within 60 s; killed")
            child.process.kill()
            child.process.wait()
        child.process = None

    def tick(self) -> None:
        """Notes every exit and starts every child that has not started yet and can."""
        for child in self.children.values():
            if child.exit_code is not None:
                continue
            if child.process is not None:
                code = child.process.poll()
                if code is not None:
                    child.process = None
                    child.exit_code = code
                    log.error(f"{child.name} exited with {code}")
                continue
            env = child.env()
            if env is None:
                continue
            child.process = (child.spawn or self._spawn)(child.cmd, env)
            log.info(f"started {child.name}")

    def stop_all(self) -> None:
        for child in self.children.values():
            if child.process is not None:
                self._stop(child)
