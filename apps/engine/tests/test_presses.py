"""A human's signed press of a strategy's command, verified and held by the supervisor.

The supervisor verifies the passkey itself, holds the press, and hands it to the strategy only
when the hold ends; a human can undo it in the hold without a signature. It judges no command:
a press reaches the strategy whatever it asks, and the strategy decides.
"""

from __future__ import annotations

import dataclasses
import json
import typing
from datetime import datetime, timedelta
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.items.contracts import CONTRACTS
from arb.supervisor.commands import CommandPresses
from arb.supervisor.held import Outcome, SignedRow
from tests.test_strategies import Used
from tests.test_supervisor import NOW, SoftPasskey

HOLD = timedelta(seconds=10)
STRATEGY = "SmaStrike-002"


def _at(t: datetime) -> str:
    return t.isoformat().replace("+00:00", "Z")


class Outcomes:
    """`request_outcomes` as the supervisor appends it: the first record of a request stays."""

    def __init__(self) -> None:
        self.rows: list[tuple[str, str, str, str | None]] = []
        self.down = False

    def record(self, request_id: str, strategy: str, outcome: str, reason: str | None) -> None:
        if self.down:
            raise RuntimeError("item store down")
        if all(r[0] != request_id for r in self.rows):
            self.rows.append((request_id, strategy, outcome, reason))


class Rows:
    def __init__(self) -> None:
        self.rows: list[SignedRow] = []
        self.undos: set[str] = set()

    def after(self, pos: int) -> list[SignedRow]:
        return [r for r in self.rows if r.pos > pos]

    def undone(self, ids: list[str]) -> set[str]:
        return self.undos & set(ids)


class Presses:
    """`strategy_commands` as the supervisor writes it."""

    def __init__(self) -> None:
        self.rows: dict[str, tuple[str, str, str | None]] = {}
        # How many of the next writes fail, as when the main database is unreachable.
        self.failing = 0

    def press(self, request: str, strategy: str, command: str, data: str | None) -> None:
        if self.failing:
            self.failing -= 1
            raise OSError("main database unreachable")
        self.rows.setdefault(request, (strategy, command, data))


@dataclasses.dataclass
class World:
    rows: Rows = dataclasses.field(default_factory=Rows)
    presses: Presses = dataclasses.field(default_factory=Presses)
    used: Used = dataclasses.field(default_factory=Used)
    passkey: SoftPasskey = dataclasses.field(default_factory=SoftPasskey)
    alerts: list[str] = dataclasses.field(default_factory=list)
    clock: list[datetime] = dataclasses.field(default_factory=lambda: [NOW])
    put_live: set[str] = dataclasses.field(default_factory=lambda: {STRATEGY})
    outcomes: Outcomes = dataclasses.field(default_factory=Outcomes)

    def make(self, config: Any = ..., sources: frozenset[str] = frozenset()) -> CommandPresses:
        return CommandPresses(
            self.rows,
            self.rows,
            self.presses,
            self.used,
            self.passkey.config if config is ... else config,
            HOLD,
            lambda s: s in self.put_live,
            lambda: self.clock[0],
            self.alerts.append,
            self.outcomes,
            lambda s: s in sources,
        )

    def later(self, by: timedelta = HOLD) -> None:
        self.clock[0] += by

    def sign(
        self,
        command: str = "leverage",
        data: str | None = "1.5",
        signed_id: str | None = None,
        **over: Any,
    ) -> str:
        body = {
            "version": 1,
            "type": "command_request",
            "strategy": STRATEGY,
            "command": command,
            "data": data,
            "text": "杠杆 1.5 倍",
            "nonce": f"{len(self.rows.rows):032x}",
            "expires_at": _at(self.clock[0] + timedelta(minutes=10)),
        } | over
        rid = body_hash(body)
        self.rows.rows.append(
            SignedRow(len(self.rows.rows) + 1, rid, body, self.passkey.approve(signed_id or rid))
        )
        return rid


@pytest.fixture
def w() -> World:
    return World()


def test_a_press_reaches_the_strategy_once_its_hold_ends(w: World) -> None:
    p = w.make()
    rid = w.sign()
    assert p.tick() == []
    assert w.presses.rows == {}
    assert "10 秒后交给策略" in w.alerts[-1] and "杠杆 1.5 倍" in w.alerts[-1]
    w.later(HOLD - timedelta(seconds=1))
    p.tick()
    assert w.presses.rows == {}
    w.later(timedelta(seconds=1))
    assert [r.id for r in p.tick()] == [rid]
    assert w.presses.rows == {rid: (STRATEGY, "leverage", "1.5")}
    assert "已交给策略" in w.alerts[-1]
    # Acted on once: read again, nothing more happens.
    w.later()
    assert p.tick() == []


def test_a_press_of_a_data_source_is_told_as_handed_to_the_data_source(w: World) -> None:
    p = w.make(sources=frozenset({STRATEGY}))
    w.sign()
    p.tick()
    assert "10 秒后交给数据源" in w.alerts[-1]
    w.later()
    p.tick()
    assert "已交给数据源" in w.alerts[-1]
    undone = w.sign()
    p.tick()
    w.rows.undos.add(undone)
    p.tick()
    assert "没有交给数据源" in w.alerts[-1]
    assert not any("策略" in a for a in w.alerts)


def test_a_default_command_is_pressed_like_any_other(w: World) -> None:
    p = w.make()
    rid = w.sign("close", None, text="立刻平仓")
    p.tick()
    w.later()
    p.tick()
    assert w.presses.rows == {rid: (STRATEGY, "close", None)}


def test_an_undo_in_the_hold_never_reaches_the_strategy(w: World) -> None:
    p = w.make()
    rid = w.sign()
    p.tick()
    w.rows.undos.add(rid)
    assert p.tick() == []
    w.later()
    assert p.tick() == []
    assert w.presses.rows == {}
    assert "已撤销" in w.alerts[-1]


@pytest.mark.parametrize(
    "change", ["unsigned", "not put live", "no passkey", "every strategy", "a pause request"]
)
def test_a_press_that_does_not_fit_reaches_nothing(w: World, change: str) -> None:
    config: Any = ...
    if change == "unsigned":
        w.sign(signed_id="ab" * 32)
    elif change == "not put live":
        w.put_live.clear()
        w.sign()
    elif change == "no passkey":
        config = None
        w.sign()
    elif change == "every strategy":
        w.sign(strategy="*")
    else:
        w.sign(type="pause_request")
    p = w.make(config)
    p.tick()
    w.later()
    assert p.tick() == []
    assert w.presses.rows == {}
    assert "被拒绝" in w.alerts[-1]


def test_a_press_is_taken_for_a_strategy_put_live_that_is_not_running(w: World) -> None:
    # Crashed, backing off or waiting for a key: its code takes the press up when it starts.
    p = w.make()
    rid = w.sign()
    p.tick()
    w.later()
    p.tick()
    assert rid in w.presses.rows


def test_what_became_of_each_press_is_recorded_for_the_console(w: World) -> None:
    p = w.make()
    applied = w.sign()
    p.tick()
    w.later()
    p.tick()
    w.put_live.clear()
    refused = w.sign()
    p.tick()
    w.put_live.add(STRATEGY)
    undone = w.sign("pause", None)
    p.tick()
    w.rows.undos.add(undone)
    p.tick()
    expired = w.sign("resume", None, expires_at=_at(w.clock[0] + timedelta(seconds=5)))
    p.tick()
    w.later()
    p.tick()
    assert w.outcomes.rows == [
        (applied, STRATEGY, "applied", None),
        (refused, STRATEGY, "refused", f"{STRATEGY} 不是已上线的策略"),
        (undone, STRATEGY, "undone", None),
        (expired, STRATEGY, "expired", None),
    ]


def test_a_press_the_database_did_not_take_is_tried_again_and_the_human_told_once(
    w: World,
) -> None:
    p = w.make()
    rid = w.sign()
    p.tick()
    w.later()
    w.presses.failing = 2
    p.tick()
    p.tick()
    assert w.presses.rows == {}
    failing = [a for a in w.alerts if "未能执行" in a]
    assert len(failing) == 1 and "main database unreachable" in failing[0]
    p.tick()
    assert w.presses.rows == {rid: (STRATEGY, "leverage", "1.5")}


def test_a_press_that_failed_until_it_expired_is_recorded_as_expired_with_what_failed(
    w: World,
) -> None:
    p = w.make()
    rid = w.sign(expires_at=_at(w.clock[0] + timedelta(seconds=30)))
    p.tick()
    w.later()
    w.presses.failing = 99
    p.tick()
    w.later(timedelta(seconds=30))
    p.tick()
    assert w.outcomes.rows == [(rid, STRATEGY, "expired", "未能执行：main database unreachable")]
    # Ended once: nothing more happens to it.
    w.presses.failing = 0
    w.later()
    p.tick()
    assert w.presses.rows == {}


def test_the_outcomes_are_the_contracts_and_the_databases() -> None:
    contract = json.loads((CONTRACTS / "request_outcomes.json").read_text())
    assert set(typing.get_args(Outcome)) == {o["id"] for o in contract["outcomes"]}
