"""Keeps which transitions the engine really made while the tests ran, for the last test of
test_machines.py to compare with what the machines define."""

from __future__ import annotations

from collections.abc import Mapping

import pytest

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


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    """The comparison comes last, and only when every file ran: a part cannot make them all."""
    last = [i for i in items if i.name == LAST]
    rest = [i for i in items if i.name != LAST]
    files = {i.path.name for i in rest}
    whole = {p.name for i in last for p in i.path.parent.glob("test_*.py")} == files
    items[:] = rest + (last if whole else [])
