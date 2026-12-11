"""A human's signed pause or resume of one strategy's new positions (#72 phase 3).

The supervisor verifies the passkey itself, holds the request, and writes `strategy_pause` only
when the hold ends. A human can undo it in the hold without a signature.
"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timedelta
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.supervisor.held import SignedRow
from arb.supervisor.pauses import EnginePauses
from tests.test_closes import HOLD, Outcomes, Rows, _at
from tests.test_strategies import Used
from tests.test_supervisor import NOW, SoftPasskey

STRATEGY = "SmaStrike-002"


class Pausing:
    def __init__(self) -> None:
        self.rows: set[str] = set()
        self.writes = 0

    def paused(self, strategy: str) -> bool:
        return strategy in self.rows

    def set_paused(self, strategy: str, paused: bool) -> bool:
        self.writes += 1
        changed = (strategy in self.rows) != paused
        if paused:
            self.rows.add(strategy)
        else:
            self.rows.discard(strategy)
        return changed


@dataclasses.dataclass
class World:
    rows: Rows
    pausing: Pausing
    used: Used
    passkey: SoftPasskey
    alerts: list[str]
    running: set[str]
    clock: list[datetime]
    put_live: set[str] = dataclasses.field(default_factory=lambda: {STRATEGY})
    outcomes: Outcomes = dataclasses.field(default_factory=lambda: Outcomes())

    def make(self, config: Any = ...) -> EnginePauses:
        return EnginePauses(
            self.rows,
            self.rows,
            self.pausing,
            self.used,
            self.passkey.config if config is ... else config,
            HOLD,
            lambda s: s in self.running,
            lambda: self.clock[0],
            self.alerts.append,
            self.outcomes,
            lambda s: s in self.put_live,
        )

    def later(self, by: timedelta = HOLD) -> None:
        self.clock[0] += by

    def sign(self, action: str = "pause", signed_id: str | None = None, **over: Any) -> str:
        body = {
            "version": 1,
            "type": "pause_request",
            "strategy": STRATEGY,
            "action": action,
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
    return World(Rows(), Pausing(), Used(), SoftPasskey(), [], {STRATEGY}, [NOW])


def test_a_signed_pause_takes_effect_once_its_hold_ends_and_a_signed_resume_lifts_it(
    w: World,
) -> None:
    p = w.make()
    w.sign("pause")
    assert p.tick() == []
    assert w.pausing.rows == set()
    assert "10 秒后生效" in w.alerts[-1] and "暂停开仓" in w.alerts[-1]
    w.later(HOLD - timedelta(seconds=1))
    p.tick()
    assert w.pausing.rows == set()
    w.later(timedelta(seconds=1))
    assert [r.body["action"] for r in p.tick()] == ["pause"]
    assert w.pausing.rows == {STRATEGY}
    assert "已暂停开仓" in w.alerts[-1]

    w.sign("resume")
    p.tick()
    assert w.pausing.rows == {STRATEGY}
    w.later()
    assert [r.body["action"] for r in p.tick()] == ["resume"]
    assert w.pausing.rows == set()
    assert "已恢复开仓" in w.alerts[-1]


def test_an_undo_in_the_hold_leaves_the_pause_as_it_was(w: World) -> None:
    p = w.make()
    rid = w.sign("pause")
    p.tick()
    w.rows.undos.add(rid)
    assert p.tick() == []
    w.later()
    assert p.tick() == []
    assert w.pausing.rows == set()
    assert w.pausing.writes == 0
    assert "暂停开仓请求已撤销" in w.alerts[-1]


@pytest.mark.parametrize(
    "change",
    [
        "unsigned",
        "paused already",
        "not paused",
        "not put live",
        "resume not running",
        "no passkey",
        "every strategy",
    ],
)
def test_a_request_that_does_not_fit_changes_nothing(w: World, change: str) -> None:
    config: Any = ...
    if change == "unsigned":
        w.sign("pause", signed_id="ab" * 32)
    elif change == "paused already":
        w.pausing.rows.add(STRATEGY)
        w.sign("pause")
    elif change == "not paused":
        w.sign("resume")
    elif change == "not put live":
        w.running.clear()
        w.put_live.clear()
        w.sign("pause")
    elif change == "resume not running":
        w.pausing.rows.add(STRATEGY)
        w.running.clear()
        w.sign("resume")
    elif change == "no passkey":
        config = None
        w.sign("pause")
    else:
        w.sign("pause", strategy="*")
    before = set(w.pausing.rows)
    p = w.make(config)
    p.tick()
    w.later()
    assert p.tick() == []
    assert w.pausing.rows == before
    assert w.pausing.writes == 0
    assert "请求被拒绝" in w.alerts[-1]


def test_a_pause_that_someone_else_made_during_the_hold_is_refused_at_its_end(w: World) -> None:
    p = w.make()
    w.sign("pause")
    p.tick()
    # The Telegram bot paused it meanwhile: the request says what the human saw.
    w.pausing.rows.add(STRATEGY)
    w.later()
    assert p.tick() == []
    assert "paused already" in w.alerts[-1]
    assert w.pausing.writes == 0


def test_a_pause_is_taken_for_a_strategy_put_live_that_is_not_running(w: World) -> None:
    # Crashed, backing off or waiting for a key: a pause only tightens, and its warden reads it
    # when it starts.
    w.running.clear()
    p = w.make()
    w.sign("pause")
    p.tick()
    w.later()
    assert [r.body["action"] for r in p.tick()] == ["pause"]
    assert w.pausing.rows == {STRATEGY}


def test_what_became_of_each_request_is_recorded_for_the_console(w: World) -> None:
    p = w.make()
    applied = w.sign("pause")
    p.tick()
    w.later()
    p.tick()
    refused = w.sign("pause")
    p.tick()
    undone = w.sign("resume")
    p.tick()
    w.rows.undos.add(undone)
    p.tick()
    expired = w.sign("resume", expires_at=_at(w.clock[0] + timedelta(seconds=5)))
    p.tick()
    w.later()
    p.tick()
    assert w.outcomes.rows == [
        (applied, STRATEGY, "applied", None),
        (refused, STRATEGY, "refused", f"{STRATEGY} is paused already"),
        (undone, STRATEGY, "undone", None),
        (expired, STRATEGY, "expired", None),
    ]


def test_a_request_acts_the_same_when_its_outcome_cannot_be_recorded(w: World) -> None:
    w.outcomes.down = True
    p = w.make()
    w.sign("pause")
    p.tick()
    w.later()
    assert [r.body["action"] for r in p.tick()] == ["pause"]
    assert w.pausing.rows == {STRATEGY}


def test_a_request_that_cannot_be_taken_is_read_again_and_the_human_told_once(w: World) -> None:
    p = w.make()
    rid = w.sign("pause")
    real = w.pausing.paused

    def unreachable(strategy: str) -> bool:
        raise ConnectionError("main database unreachable")

    w.pausing.paused = unreachable  # type: ignore[method-assign]
    p.tick()
    p.tick()
    assert not p.holds(rid)
    failing = [a for a in w.alerts if "未能执行" in a]
    assert len(failing) == 1 and "main database unreachable" in failing[0]
    w.pausing.paused = real  # type: ignore[method-assign]
    p.tick()
    assert p.holds(rid)
    w.later()
    p.tick()
    assert w.pausing.rows == {STRATEGY}
