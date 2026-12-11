"""A human's signed close request, verified and held by the supervisor itself (#72 phase 3).

After the hold the supervisor pauses the strategy's new positions and asks its warden to close,
naming the request. A human can undo it in the hold without a signature. The console never writes
`strategy_pause` or `strategy_close_requests`: only the supervisor does, after its own check.
"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timedelta
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.supervisor.closes import EngineCloses
from arb.supervisor.held import SignedRow
from tests.test_strategies import Used
from tests.test_supervisor import NOW, SoftPasskey

HOLD = timedelta(seconds=10)
STRATEGY = "SmaStrike-002"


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


class Closing:
    def __init__(self) -> None:
        self.closed: list[tuple[str, str, str]] = []
        # How many of the next writes fail, as when the main database is unreachable.
        self.failing = 0

    def close(self, strategy: str, by: str, close_request: str) -> None:
        if self.failing:
            self.failing -= 1
            raise OSError("main database unreachable")
        self.closed.append((strategy, by, close_request))


@dataclasses.dataclass
class World:
    rows: Rows
    closing: Closing
    used: Used
    passkey: SoftPasskey
    alerts: list[str]
    running: set[str]
    clock: list[datetime]
    closes: EngineCloses

    def make(self) -> EngineCloses:
        return EngineCloses(
            self.rows,
            self.rows,
            self.closing,
            self.used,
            self.passkey.config,
            HOLD,
            lambda s: s in self.running,
            lambda: self.clock[0],
            self.alerts.append,
        )

    def later(self, by: timedelta) -> None:
        self.clock[0] += by

    def body(self, **over: Any) -> dict[str, Any]:
        body = {
            "version": 1,
            "type": "close_request",
            "strategy": STRATEGY,
            "positions": [
                {"instrument": "BTC-USD-261218-92000-P", "side": "short", "contracts": "5"}
            ],
            "nonce": f"{len(self.rows.rows):032x}",
            "expires_at": _at(self.clock[0] + timedelta(minutes=10)),
        }
        return body | over

    def sign(self, body: dict[str, Any] | None = None, signed_id: str | None = None) -> str:
        body = body or self.body()
        rid = body_hash(body)
        assertion = self.passkey.approve(signed_id or rid)
        self.rows.rows.append(SignedRow(len(self.rows.rows) + 1, rid, body, assertion))
        return rid


def strategies(rows: list[SignedRow]) -> list[str]:
    return [r.body["strategy"] for r in rows]


def _at(t: datetime) -> str:
    return t.isoformat().replace("+00:00", "Z")


@pytest.fixture
def w() -> World:
    world = World(Rows(), Closing(), Used(), SoftPasskey(), [], {STRATEGY}, [NOW], None)  # type: ignore[arg-type]
    world.closes = world.make()
    return world


def test_a_signed_close_request_pauses_and_closes_once_its_hold_ends(w: World) -> None:
    rid = w.sign()
    assert w.closes.tick() == []
    assert w.closes.holds(rid)
    assert w.closing.closed == []
    assert "10 秒后暂停开仓并开始平仓" in w.alerts[-1]
    w.later(HOLD - timedelta(seconds=1))
    assert w.closes.tick() == []
    w.later(timedelta(seconds=1))
    assert strategies(w.closes.tick()) == [STRATEGY]
    assert w.closing.closed == [(STRATEGY, f"passkey (request {rid[:12]})", rid)]
    assert "已暂停开仓并开始平仓" in w.alerts[-1]
    # Each id acts once: read again, here or after a restart, it closes nothing more.
    w.rows.rows.append(dataclasses.replace(w.rows.rows[0], pos=2))
    w.later(HOLD)
    assert w.closes.tick() == []
    restarted = w.make()
    restarted.tick()
    w.later(HOLD)
    assert restarted.tick() == []
    assert len(w.closing.closed) == 1


def test_a_human_undoes_it_in_its_hold_without_a_signature(w: World) -> None:
    rid = w.sign()
    w.closes.tick()
    w.rows.undos.add(rid)
    assert w.closes.tick() == []
    assert not w.closes.holds(rid)
    assert "平仓请求已撤销" in w.alerts[-1]
    w.later(HOLD)
    assert w.closes.tick() == []
    assert w.closing.closed == []
    assert w.used.used(rid)


def test_an_undo_after_the_hold_ended_changes_nothing(w: World) -> None:
    rid = w.sign()
    w.closes.tick()
    w.later(HOLD)
    assert strategies(w.closes.tick()) == [STRATEGY]
    w.rows.undos.add(rid)
    assert w.closes.tick() == []
    assert len(w.closing.closed) == 1


def test_after_a_restart_a_held_request_is_held_again_in_full_and_its_undo_still_counts(
    w: World,
) -> None:
    rid = w.sign()
    w.closes.tick()
    w.later(HOLD - timedelta(seconds=1))
    restarted = w.make()
    restarted.tick()
    w.later(timedelta(seconds=1))
    assert restarted.tick() == []
    w.later(HOLD)
    assert strategies(restarted.tick()) == [STRATEGY]

    other = w.sign()
    w.rows.undos.add(other)
    again = w.make()
    again.tick()
    w.later(HOLD)
    assert again.tick() == []
    assert [c[2] for c in w.closing.closed] == [rid]


@pytest.mark.parametrize(
    "change",
    [
        "unsigned",
        "altered",
        "too long",
        "not a close request",
        "zero contracts",
        "not running",
        "another passkey",
    ],
)
def test_a_request_that_is_not_exactly_the_signed_one_closes_nothing(w: World, change: str) -> None:
    body = w.body()
    if change == "unsigned":
        w.sign(body, signed_id="ab" * 32)
    elif change == "altered":
        w.sign({**body, "strategy": "Other-001"}, signed_id=body_hash(body))
    elif change == "too long":
        w.sign(w.body(expires_at=_at(w.clock[0] + timedelta(minutes=16))))
    elif change == "not a close request":
        w.sign({**body, "type": "resume"})
    elif change == "zero contracts":
        w.sign(
            w.body(
                positions=[
                    {"instrument": "BTC-USD-261218-92000-P", "side": "short", "contracts": "0"}
                ]
            )
        )
    elif change == "not running":
        w.running.clear()
        w.sign(body)
    else:
        w.passkey = SoftPasskey()
        w.sign(body)
    assert w.closes.tick() == []
    w.later(HOLD)
    assert w.closes.tick() == []
    assert w.closing.closed == []
    assert "平仓请求被拒绝" in w.alerts[-1]


def test_before_a_passkey_is_configured_nothing_is_closed(w: World) -> None:
    w.sign()
    unconfigured = EngineCloses(
        w.rows,
        w.rows,
        w.closing,
        w.used,
        None,
        HOLD,
        lambda s: True,
        lambda: w.clock[0],
        w.alerts.append,
    )
    unconfigured.tick()
    w.later(HOLD)
    assert unconfigured.tick() == []
    assert w.closing.closed == []


def test_one_request_per_strategy_is_held_at_a_time(w: World) -> None:
    first = w.sign()
    w.closes.tick()
    second = w.sign()
    w.closes.tick()
    assert w.closes.holds(first) and not w.closes.holds(second)
    assert "another close request for SmaStrike-002 is in its hold" in w.alerts[-1]
    w.later(HOLD)
    assert strategies(w.closes.tick()) == [STRATEGY]
    assert [c[2] for c in w.closing.closed] == [first]


def test_a_request_that_expires_in_its_hold_or_whose_strategy_stopped_closes_nothing(
    w: World,
) -> None:
    w.sign(w.body(expires_at=_at(w.clock[0] + timedelta(seconds=5))))
    w.closes.tick()
    w.later(HOLD)
    assert w.closes.tick() == []
    assert "expired in its hold" in w.alerts[-1]

    w.sign()
    w.closes.tick()
    w.running.clear()
    w.later(HOLD)
    assert w.closes.tick() == []
    assert "no longer a running strategy" in w.alerts[-1]
    assert w.closing.closed == []


def test_an_old_request_read_again_after_a_restart_is_passed_over_quietly(w: World) -> None:
    w.sign(w.body(expires_at=_at(w.clock[0] + timedelta(minutes=1))))
    w.later(timedelta(minutes=2))
    assert w.closes.tick() == []
    assert w.alerts == []


@pytest.mark.parametrize(
    ("raw", "seconds"), [(None, 10.0), ("2", 2.0), ("0", 0.0), ("-1", None), ("ten", None)]
)
def test_the_hold_comes_from_approval_hold_seconds(
    monkeypatch: pytest.MonkeyPatch, raw: str | None, seconds: float | None
) -> None:
    from arb.config import approval_hold

    if raw is None:
        monkeypatch.delenv("APPROVAL_HOLD_SECONDS", raising=False)
    else:
        monkeypatch.setenv("APPROVAL_HOLD_SECONDS", raw)
    if seconds is None:
        with pytest.raises(SystemExit, match="APPROVAL_HOLD_SECONDS"):
            approval_hold()
    else:
        assert approval_hold() == timedelta(seconds=seconds)


def test_a_close_that_fails_to_write_stays_held_and_is_tried_again(w: World) -> None:
    rid = w.sign()
    w.closes.tick()
    w.closing.failing = 2
    w.later(HOLD)
    assert w.closes.tick() == [] and w.closes.holds(rid)
    assert "平仓未能执行" in w.alerts[-1] and "main database unreachable" in w.alerts[-1]
    alerts = len(w.alerts)
    assert w.closes.tick() == [] and len(w.alerts) == alerts  # alerted once, not each tick
    assert strategies(w.closes.tick()) == [STRATEGY]
    assert w.closing.closed == [(STRATEGY, f"passkey (request {rid[:12]})", rid)]
    assert not w.closes.holds(rid) and "已暂停开仓并开始平仓" in w.alerts[-1]


def test_a_close_that_never_writes_gives_up_at_expiry_and_says_so(w: World) -> None:
    rid = w.sign()
    w.closes.tick()
    w.closing.failing = 1000
    w.later(HOLD)
    w.closes.tick()
    w.later(timedelta(minutes=10))
    assert w.closes.tick() == [] and not w.closes.holds(rid)
    assert "平仓请求被拒绝" in w.alerts[-1]
    assert "could not be carried out before it expired: main database unreachable" in w.alerts[-1]
    assert w.used.used(rid)
