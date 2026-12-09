"""A strategy's state as the supervisor derives it reproduces every shared vector."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest

from arb.supervisor.state import RUNS, Facts, Registration, Request, derive

CONTRACTS = Path(__file__).resolve().parents[3] / "contracts"
DEFINITION = json.loads((CONTRACTS / "strategy_states.json").read_text())
CASES = json.loads((CONTRACTS / "vectors" / "strategy_state.json").read_text())["cases"]


def _time(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def _facts(f: dict[str, Any]) -> Facts:
    reg = f["registration"]
    return Facts(
        now=_time(f["now"]),
        enabled=f["enabled"],
        approved=f["approved"],
        hold_seconds=f["hold_seconds"],
        requests=[
            Request(r["manifest"], r["previous"], _time(r["requested_at"])) for r in f["requests"]
        ],
        registration=None
        if reg is None
        else Registration(
            reg["action"], reg["manifest"], _time(reg["submitted_at"]), _time(reg["expires_at"])
        ),
        read_slots=f["read_slots"],
        read_keys=frozenset(f["read_keys"]),
    )


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_reproduces_the_shared_vector(case: dict[str, Any]) -> None:
    state = derive(_facts(case["facts"]))
    assert (state.state, list(state.slots)) == (case["state"], case["slots"])


def test_knows_exactly_the_states_of_the_definition_and_runs_the_same_ones() -> None:
    assert {s["id"] for s in DEFINITION["states"]} == {c["state"] for c in CASES}
    assert set(DEFINITION["runs"]) == RUNS
