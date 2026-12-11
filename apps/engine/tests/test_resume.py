"""A halted or reducing strategy comes back only with a human's passkey-signed resume (#48 A4).

The supervisor reads resume requests from the item store, verifies each itself and writes ACTIVE
once; the trading state never loosens by itself.
"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timedelta
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.supervisor.held import SignedRow
from arb.supervisor.resume import EngineResumes, TradingStates, to_restart
from tests.test_strategies import Used
from tests.test_supervisor import NOW, SoftPasskey

HALT = "daily reconciliation: venue short 2, receipts short 1"


class States:
    def __init__(self) -> None:
        self.rows = {"SmaStrike-002": ("HALTED", HALT), "*": ("ACTIVE", "")}
        # How many of the next resumes fail to write.
        self.failing = 0

    def get(self, strategy: str) -> tuple[str, str] | None:
        return self.rows.get(strategy)

    def resume(self, strategy: str, was: str, seen: str, reason: str) -> bool:
        if self.failing:
            self.failing -= 1
            raise OSError("main database unreachable")
        if self.rows.get(strategy) != (was, seen):
            return False
        self.rows[strategy] = ("ACTIVE", reason)
        return True


class Rows:
    def __init__(self) -> None:
        self.rows: list[SignedRow] = []
        self.undos: set[str] = set()

    def after(self, pos: int) -> list[SignedRow]:
        return [r for r in self.rows if r.pos > pos]

    def undone(self, ids: list[str]) -> set[str]:
        return self.undos & set(ids)


HOLD = timedelta(seconds=10)


def resumes(
    rows: Rows,
    states: TradingStates,
    used: Used,
    config: Any,
    now: Any = lambda: NOW,
    alert: Any = None,
    hold: timedelta = HOLD,
) -> EngineResumes:
    return EngineResumes(rows, rows, states, used, config, hold, now, alert or (lambda _: None))


def strategies(rows: list[SignedRow]) -> list[str]:
    return [r.body["strategy"] for r in rows]


@dataclasses.dataclass
class Engine:
    states: States
    rows: Rows
    used: Used
    passkey: SoftPasskey
    alerts: list[str]
    clock: list[datetime]
    resumes: EngineResumes

    def make(self, config: Any = ..., used: Used | None = None) -> EngineResumes:
        return resumes(
            self.rows,
            self.states,
            used or self.used,
            self.passkey.config if config is ... else config,
            lambda: self.clock[0],
            self.alerts.append,
        )

    def later(self, by: timedelta = HOLD) -> None:
        self.clock[0] += by

    def held_then(self, r: EngineResumes | None = None) -> list[str]:
        """One tick to take the request into the hold, another once the hold has ended."""
        r = r or self.resumes
        first = strategies(r.tick())
        self.later()
        return first + strategies(r.tick())

    def request(self, **over: Any) -> dict[str, Any]:
        body = {
            "version": 1,
            "type": "resume",
            "target": "engine",
            "strategy": "SmaStrike-002",
            "from": "HALTED",
            "seen": HALT,
            "nonce": f"{len(self.rows.rows):032x}",
            "expires_at": (NOW + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
        }
        return body | over

    def sign(self, body: dict[str, Any], signed_id: str | None = None) -> str:
        rid = body_hash(body)
        assertion = self.passkey.approve(signed_id or rid)
        self.rows.rows.append(SignedRow(len(self.rows.rows) + 1, rid, body, assertion))
        return rid


@pytest.fixture
def e() -> Engine:
    states, rows, used, p, alerts = States(), Rows(), Used(), SoftPasskey(), []
    engine = Engine(states, rows, used, p, alerts, [NOW], None)  # type: ignore[arg-type]
    engine.resumes = engine.make()
    return engine


def test_a_signed_resume_returns_the_strategy_to_active_once_after_its_hold(e: Engine) -> None:
    rid = e.sign(e.request())
    assert e.resumes.tick() == []
    assert e.resumes.holds(rid)
    assert e.states.rows["SmaStrike-002"] == ("HALTED", HALT)
    assert "10 秒后生效" in e.alerts[-1]
    e.later(HOLD - timedelta(seconds=1))
    assert e.resumes.tick() == []
    e.later(timedelta(seconds=1))
    assert strategies(e.resumes.tick()) == ["SmaStrike-002"]
    assert e.states.rows["SmaStrike-002"] == (
        "ACTIVE",
        f"resumed with passkey (request {rid[:12]})",
    )
    # Halted again later: the same approval, sent again, resumes nothing.
    e.states.rows["SmaStrike-002"] = ("HALTED", HALT)
    e.rows.rows.append(dataclasses.replace(e.rows.rows[0], pos=2))
    assert e.held_then() == []
    assert e.held_then(e.make()) == []
    assert e.states.rows["SmaStrike-002"][0] == "HALTED"


def test_a_resume_undone_in_its_hold_changes_nothing(e: Engine) -> None:
    rid = e.sign(e.request())
    e.resumes.tick()
    e.rows.undos.add(rid)
    assert e.resumes.tick() == []
    assert "恢复交易请求已撤销" in e.alerts[-1]
    e.later()
    assert e.resumes.tick() == []
    assert e.states.rows["SmaStrike-002"] == ("HALTED", HALT)


def test_a_state_that_changed_during_the_hold_refuses_the_resume(e: Engine) -> None:
    e.sign(e.request())
    e.resumes.tick()
    e.states.rows["SmaStrike-002"] = ("HALTED", "margin ratio below the stop line")
    e.later()
    assert e.resumes.tick() == []
    assert "not what was approved" in e.alerts[-1]
    assert e.states.rows["SmaStrike-002"][1] == "margin ratio below the stop line"


def test_before_a_passkey_is_configured_no_resume_loosens_anything(e: Engine) -> None:
    e.sign(e.request())
    assert e.held_then(e.make(config=None)) == []
    assert e.states.rows["SmaStrike-002"][0] == "HALTED"


@pytest.mark.parametrize(
    "change",
    [
        "unsigned",
        "altered",
        "too long",
        "another halt",
        "now reducing",
        "another passkey",
    ],
)
def test_a_resume_that_is_not_exactly_the_approved_one_changes_nothing(
    e: Engine, change: str
) -> None:
    body = e.request()
    if change == "unsigned":
        e.sign(body, signed_id="ab" * 32)
    elif change == "altered":
        e.sign({**body, "strategy": "*"}, signed_id=body_hash(body))
    elif change == "too long":
        e.sign(
            e.request(expires_at=(NOW + timedelta(minutes=16)).isoformat().replace("+00:00", "Z"))
        )
    elif change == "another halt":
        e.states.rows["SmaStrike-002"] = ("HALTED", "margin ratio below the stop line")
        e.sign(body)
    elif change == "now reducing":
        e.states.rows["SmaStrike-002"] = ("REDUCING", HALT)
        e.sign(body)
    else:
        other = SoftPasskey()
        rid = body_hash(body)
        e.rows.rows.append(SignedRow(1, rid, body, other.approve(rid)))
    before = dict(e.states.rows)
    assert e.held_then() == []
    assert e.states.rows == before
    assert len(e.alerts) == 1 and "被拒绝" in e.alerts[0]


def test_a_restart_over_old_requests_resumes_nothing_and_alerts_nothing(e: Engine) -> None:
    # Review of batch 2: used marks are pruned at expiry, and a restart reads every row again.
    e.sign(e.request(expires_at="2026-12-08T08:58:00Z"))
    e.sign(e.request(strategy="*", expires_at="2026-12-08T08:58:00Z"))
    e.sign(e.request(), signed_id="ab" * 32)
    e.later(timedelta(hours=1))
    assert e.held_then(e.make(used=Used())) == []
    assert e.alerts == []
    assert e.states.rows["SmaStrike-002"] == ("HALTED", HALT)


def test_without_a_request_the_state_never_loosens(e: Engine) -> None:
    for _ in range(3):
        assert e.held_then() == []
    assert e.states.rows["SmaStrike-002"] == ("HALTED", HALT)


def test_a_resume_restarts_the_strategy_so_its_start_check_runs_again() -> None:
    running = {"SmaStrike-002": "h1", "Agent-001": "h2"}
    assert to_restart(["SmaStrike-002"], running) == ["SmaStrike-002"]
    assert to_restart(["*"], running) == ["Agent-001", "SmaStrike-002"]
    assert to_restart(["Off-001"], running) == []


def test_a_resume_that_fails_to_write_stays_held_and_is_tried_again(e: Engine) -> None:
    rid = e.sign(e.request())
    e.states.failing = 1
    assert e.held_then() == [] and e.resumes.holds(rid)
    assert "恢复交易未能执行" in e.alerts[-1]
    assert strategies(e.resumes.tick()) == ["SmaStrike-002"]
    assert e.states.rows["SmaStrike-002"][0] == "ACTIVE" and not e.resumes.holds(rid)
