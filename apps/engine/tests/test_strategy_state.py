"""A strategy's state as the supervisor derives it reproduces every shared vector."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest

from arb.supervisor.state import (
    Decision,
    Facts,
    KeyReceipt,
    Registration,
    Request,
    derive,
    runs,
)

CONTRACTS = Path(__file__).resolve().parents[3] / "contracts"
DEFINITION = json.loads((CONTRACTS / "strategy_states.json").read_text())
CASES = json.loads((CONTRACTS / "vectors" / "strategy_state.json").read_text())["cases"]


def _time(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def _facts(f: dict[str, Any]) -> Facts:
    reg = f["registration"]
    decision = None if reg is None else reg["decision"]
    return Facts(
        enabled=f["enabled"],
        approved=f["approved"],
        requests=[
            Request(r["manifest"], r["previous"], _time(r["requested_at"])) for r in f["requests"]
        ],
        registration=None
        if reg is None
        else Registration(
            reg["action"],
            reg["manifest"],
            _time(reg["submitted_at"]),
            None
            if decision is None
            else Decision(decision["status"], decision.get("detail"), decision.get("hold_ends")),
        ),
        approval=None
        if f["approval"] is None
        else Decision(
            f["approval"]["status"], f["approval"].get("detail"), f["approval"].get("hold_ends")
        ),
        read_slots=f["read_slots"],
        read_keys=frozenset(f["read_keys"]),
        read_bindings=f["read_bindings"],
        trade_slots=f["trade_slots"],
        trade_receipts=[
            KeyReceipt(r["slot"], r["status"], r.get("detail")) for r in f["trade_receipts"]
        ],
    )


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_reproduces_the_shared_vector(case: dict[str, Any]) -> None:
    state = derive(_facts(case["facts"]))
    assert (state.state, list(state.slots), state.hold_ends, state.reason) == (
        case["state"],
        case["slots"],
        case.get("hold_ends"),
        case.get("reason"),
    )
    assert runs(_facts(case["facts"])) is case["runs"]


def test_knows_exactly_the_states_of_the_definition() -> None:
    assert {s["id"] for s in DEFINITION["states"]} == {c["state"] for c in CASES}
