"""Keeps which transitions the engine really made while the tests ran, for the last test of
test_machines.py to compare with what the machines define. Tests run in several processes side by
side: then each hands over what it saw, and the comparison is made once, where all of it is."""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Any

import pytest

from engine import box, confine
from engine.machine import Machines, Step

#: (machine, state, event, the guard that let it through)
MADE: set[tuple[str, str, str, str | None]] = set()
LAST = "test_the_engine_makes_every_transition_it_owns"
_step = Machines.step


def step(
    self: Machines, machine: str, state: str, event: str, guards: Mapping[str, bool] | None = None
) -> Step | None:
    found = _step(self, machine, state, event, guards)
    if found is not None:
        for t in self._all[machine]["transitions"]:
            when = t.get("when")
            if state in t["from"] and t["on"] == event and (not when or (guards or {}).get(when)):
                MADE.add((machine, state, event, when))
                break
    return found


Machines.step = step  # type: ignore[method-assign]

# On its machine there is one engine. Here there are several, and each needs users of its own, or
# the packages of one would see those of another.
_nth = int(os.environ.get("PYTEST_XDIST_WORKER", "gw0")[2:])
box._uids = iter(range(confine.FIRST_UID + _nth * 10_000, confine.FIRST_UID + (_nth + 1) * 10_000))


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """The comparison comes last, and only when every file ran: a part cannot make them all."""
    last = [i for i in items if i.name == LAST]
    rest = [i for i in items if i.name != LAST]
    files = {i.path.name for i in rest}
    whole = {p.name for i in last for p in i.path.parent.glob("test_*.py")} == files
    if hasattr(config, "workeroutput"):
        config.workeroutput["whole"] = whole
        whole = False
    items[:] = rest + (last if whole else [])


_whole = False


@pytest.hookimpl(optionalhook=True)
def pytest_testnodedown(node: Any, error: object) -> None:
    global _whole
    told = getattr(node, "workeroutput", {})
    _whole |= told.get("whole", False)
    MADE.update(tuple(t) for t in told.get("made", []))


def pytest_sessionfinish(session: pytest.Session) -> None:
    if hasattr(session.config, "workeroutput"):
        session.config.workeroutput["made"] = [list(t) for t in MADE]
    elif _whole:
        from tests import test_machines

        try:
            getattr(test_machines, LAST)()
        except AssertionError as e:
            print(f"\nFAILED {LAST}\n{e}")
            session.exitstatus = pytest.ExitCode.TESTS_FAILED
