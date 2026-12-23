"""The state machines of contracts/machines/, followed exactly as they are written."""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class Step:
    state: str
    effects: tuple[str, ...]


class Machines:
    def __init__(self, contracts: Path) -> None:
        self._all: dict[str, dict[str, Any]] = {
            p.stem: json.loads(p.read_text()) for p in (contracts / "machines").glob("*.json")
        }

    def initial(self, machine: str) -> str:
        return str(self._all[machine]["initial"])

    def label(self, machine: str, state: str) -> str:
        return str(self._all[machine]["states"][state]["label"])

    def step(
        self, machine: str, state: str, event: str, guards: Mapping[str, bool] | None = None
    ) -> Step | None:
        """Where the event leads, or None when it changes nothing here."""
        m = self._all[machine]
        if event not in m["events"]:
            raise ValueError(f"{machine} has no event {event}")
        for t in m["transitions"]:
            if state in t["from"] and t["on"] == event:
                when = t.get("when")
                if when is None or (guards or {}).get(when, False):
                    return Step(t.get("to", state), tuple(t.get("do", ())))
        return None
