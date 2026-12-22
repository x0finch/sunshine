"""Every state machine in contracts/machines is complete: nothing unreachable, no dead end, no
two answers to one event. The broken machines below prove the check sees each of those."""

from __future__ import annotations

import copy
import json
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import jsonschema
import pytest

from engine.config import Config
from engine.machine import Machines
from engine.store import Store, iso
from tests.conftest import MADE

Machine = dict[str, Any]
CONTRACTS = Config.contracts
SCHEMA = jsonschema.Draft202012Validator(
    json.loads((CONTRACTS / "schemas" / "machine.schema.json").read_text())
)
MACHINES = {p.stem: json.loads(p.read_text()) for p in (CONTRACTS / "machines").glob("*.json")}


def problems(machine: Machine) -> list[str]:
    found = [e.message for e in SCHEMA.iter_errors(machine)]
    if found:
        return found
    states, events = machine["states"], machine["events"]
    named = {machine["initial"], *(t["to"] for t in machine["transitions"] if "to" in t)}
    named |= {s for t in machine["transitions"] for s in t["from"]}
    used = {t["on"] for t in machine["transitions"]}
    found += [f"unknown state {s}" for s in sorted(named - states.keys())]
    found += [f"unknown event {e}" for e in sorted(used - events.keys())]
    found += [f"unused event {e}" for e in sorted(events.keys() - used)]
    if found:
        return found

    answers: dict[tuple[str, str], list[str | None]] = defaultdict(list)
    leads: dict[str, set[str]] = defaultdict(set)
    for t in machine["transitions"]:
        for state in t["from"]:
            answers[state, t["on"]].append(t.get("when"))
            leads[state].add(t.get("to", state))
            if "to" not in t and "do" not in t:
                found.append(f"{state} on {t['on']} does nothing")
    for (state, event), guards in answers.items():
        if None in guards[:-1] or len(set(guards)) < len(guards):
            found.append(f"ambiguous: {state} on {event}")

    def reach(start: str) -> set[str]:
        seen, todo = {start}, [start]
        while todo:
            todo += (new := leads[todo.pop()] - seen)
            seen |= new
        return seen

    final = {s for s, spec in states.items() if spec.get("final")}
    found += [f"unreachable: {s}" for s in sorted(states.keys() - reach(machine["initial"]))]
    for state in states:
        if state in final and leads[state]:
            found.append(f"final but left: {state}")
        if state not in final and not leads[state] - {state}:
            found.append(f"dead end: {state}")
        if final and not reach(state) & final:
            found.append(f"never ends: {state}")
    return found


@pytest.mark.parametrize("name", sorted(MACHINES))
def test_a_machine_is_complete(name: str) -> None:
    assert problems(MACHINES[name]) == []


def changed(**edit: Any) -> Machine:
    machine: Machine = copy.deepcopy(MACHINES["upload"])
    machine |= edit
    return machine


UPLOAD = MACHINES["upload"]["transitions"]


@pytest.mark.parametrize(
    ("machine", "problem"),
    [
        (changed(transitions=UPLOAD[1:]), "unused event LINK_UP"),
        (changed(initial="uploading", transitions=UPLOAD[:2] + UPLOAD[3:]), "unused event ERROR"),
        (changed(initial="nowhere"), "unknown state nowhere"),
        (
            changed(transitions=[*UPLOAD, {"from": ["buffered"], "on": "LINK_UP", "to": "stored"}]),
            "ambiguous: buffered on LINK_UP",
        ),
        (
            changed(transitions=[*UPLOAD, {"from": ["stored"], "on": "ERROR", "to": "buffered"}]),
            "final but left: stored",
        ),
        (
            changed(
                states=MACHINES["upload"]["states"] | {"lost": {"label": "丢失", "meaning": "x"}}
            ),
            "unreachable: lost",
        ),
        (
            changed(
                transitions=[
                    *({**t, "to": "buffered"} if t["on"] == "CONFIRMED" else t for t in UPLOAD)
                ]
            ),
            "never ends: buffered",
        ),
    ],
)
def test_an_incomplete_machine_is_refused(machine: Machine, problem: str) -> None:
    assert problem in problems(machine)


def test_an_order_is_never_sent_again_without_a_new_signature() -> None:
    into_sending = [t for t in MACHINES["order"]["transitions"] if t.get("to") == "recorded"]
    sending = [t for t in MACHINES["order"]["transitions"] if "send_request" in t.get("do", [])]
    assert into_sending == sending
    assert [(t["from"], t["on"], t["when"]) for t in sending] == [
        (["waiting", "resign"], "SIGNED", "acceptable")
    ]


OURS = sorted(name for name, m in MACHINES.items() if m["owner"] == "engine")


@pytest.mark.parametrize("name", sorted(set(OURS) - {"upload"}))
def test_every_event_in_every_state_moves_as_defined_or_leaves_no_trace(
    tmp_path: Path, name: str
) -> None:
    """On the engine's real storage, read again as after a restart."""
    machine, made = MACHINES[name], set(MADE)
    now = lambda: datetime(2026, 1, 1, tzinfo=UTC)  # noqa: E731
    store = Store(tmp_path / "db", Machines(CONTRACTS), now)
    expected = {}
    for state in machine["states"]:
        for event in machine["events"]:
            guards = [None, *{t["when"]: 0 for t in machine["transitions"] if "when" in t}]
            for guard in guards:
                id = f"{state} {event} {guard}"
                store._db.execute("INSERT INTO things VALUES (?, ?, ?, '{}')", (name, id, state))
                thing = store.get(name, id)
                assert thing is not None
                effects = store.move(thing, event, {guard: True} if guard else None, said="yes")
                rules = [
                    t
                    for t in machine["transitions"]
                    if state in t["from"] and t["on"] == event and t.get("when") in (None, guard)
                ]
                # The guarded rule, where its guard holds, comes before the one without.
                rule = min(rules, key=lambda t: t.get("when") is None, default=None)
                if rule is None:
                    assert effects is None, id
                    expected[id] = (state, {}, [])
                else:
                    assert effects == tuple(rule.get("do", ())), id
                    to = rule.get("to", state)
                    expected[id] = (to, {"said": "yes"}, [(event, to)] if to != state else [])
    store.close()
    store = Store(tmp_path / "db", Machines(CONTRACTS), now)
    for id, (state, data, history) in expected.items():
        thing = store.get(name, id)
        assert thing is not None
        assert (thing.state, thing.data, store.history(name, id)) == (state, data, history), id
    told = [u["data"] for u in store.take_uploads(10_000, 10**9)]
    assert {(t["id"], t["to"]) for t in told} == {
        (id, state) for id, (state, _, history) in expected.items() if history
    }
    assert all(t["at"] == iso(now()) for t in told)
    store.close()
    MADE.clear()
    MADE.update(made)


def test_the_engine_makes_every_transition_it_owns() -> None:
    """Every rule of every machine was followed by a test that ran the engine as it runs."""
    defined = {
        (name, state, t["on"], t.get("when"))
        for name in OURS
        for t in MACHINES[name]["transitions"]
        for state in t["from"]
    }
    never = sorted(" ".join(map(str, t)) for t in defined - MADE)
    assert not never, "never made:\n" + "\n".join(never)
