"""A halted or reducing strategy comes back only with a human's passkey-signed resume (#48 A4).

The supervisor reads resume requests from the item store, verifies each itself and writes ACTIVE
once; the trading state never loosens by itself.
"""

from __future__ import annotations

import dataclasses
from datetime import timedelta
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.supervisor.resume import EngineResumes, ResumeRow, to_restart
from tests.test_strategies import Used
from tests.test_supervisor import NOW, SoftPasskey

HALT = "daily reconciliation: venue short 2, receipts short 1"


class States:
    def __init__(self) -> None:
        self.rows = {"SmaStrike-002": ("HALTED", HALT), "*": ("ACTIVE", "")}

    def get(self, strategy: str) -> tuple[str, str] | None:
        return self.rows.get(strategy)

    def resume(self, strategy: str, was: str, seen: str, reason: str) -> bool:
        if self.rows.get(strategy) != (was, seen):
            return False
        self.rows[strategy] = ("ACTIVE", reason)
        return True


class Rows:
    def __init__(self) -> None:
        self.rows: list[ResumeRow] = []

    def after(self, pos: int) -> list[ResumeRow]:
        return [r for r in self.rows if r.pos > pos]


@dataclasses.dataclass
class Engine:
    states: States
    rows: Rows
    used: Used
    passkey: SoftPasskey
    alerts: list[str]
    resumes: EngineResumes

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
        self.rows.rows.append(ResumeRow(len(self.rows.rows) + 1, rid, body, assertion))
        return rid


@pytest.fixture
def e() -> Engine:
    states, rows, used, p, alerts = States(), Rows(), Used(), SoftPasskey(), []
    return Engine(
        states,
        rows,
        used,
        p,
        alerts,
        EngineResumes(rows, states, used, p.config, lambda: NOW, alerts.append),
    )


def test_a_signed_resume_returns_the_strategy_to_active_once(e: Engine) -> None:
    rid = e.sign(e.request())
    assert e.resumes.tick() == ["SmaStrike-002"]
    assert e.states.rows["SmaStrike-002"] == (
        "ACTIVE",
        f"resumed with passkey (request {rid[:12]})",
    )
    # Halted again later: the same approval, sent again, resumes nothing.
    e.states.rows["SmaStrike-002"] = ("HALTED", HALT)
    e.rows.rows.append(dataclasses.replace(e.rows.rows[0], pos=2))
    assert e.resumes.tick() == []
    assert (
        EngineResumes(
            e.rows, e.states, e.used, e.passkey.config, lambda: NOW, e.alerts.append
        ).tick()
        == []
    )
    assert e.states.rows["SmaStrike-002"][0] == "HALTED"


def test_before_a_passkey_is_configured_no_resume_loosens_anything(e: Engine) -> None:
    e.sign(e.request())
    unconfigured = EngineResumes(e.rows, e.states, e.used, None, lambda: NOW, e.alerts.append)
    assert unconfigured.tick() == []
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
        e.rows.rows.append(ResumeRow(1, rid, body, other.approve(rid)))
    before = dict(e.states.rows)
    assert e.resumes.tick() == []
    assert e.states.rows == before
    assert len(e.alerts) == 1 and "被拒绝" in e.alerts[0]


def test_a_restart_over_old_requests_resumes_nothing_and_alerts_nothing(e: Engine) -> None:
    # Review of batch 2: used marks are pruned at expiry, and a restart reads every row again.
    e.sign(e.request(expires_at="2026-12-08T08:59:00Z"))
    e.sign(e.request(strategy="*", expires_at="2026-12-08T08:58:00Z"))
    e.sign(e.request(), signed_id="ab" * 32)
    later = NOW + timedelta(hours=1)
    restarted = EngineResumes(
        e.rows, e.states, Used(), e.passkey.config, lambda: later, e.alerts.append
    )
    assert restarted.tick() == []
    assert e.alerts == []
    assert e.states.rows["SmaStrike-002"] == ("HALTED", HALT)


def test_without_a_request_the_state_never_loosens(e: Engine) -> None:
    for _ in range(3):
        assert e.resumes.tick() == []
    assert e.states.rows["SmaStrike-002"] == ("HALTED", HALT)


def test_a_resume_restarts_the_strategy_so_its_start_check_runs_again() -> None:
    running = {"SmaStrike-002": "h1", "Agent-001": "h2"}
    assert to_restart(["SmaStrike-002"], running) == ["SmaStrike-002"]
    assert to_restart(["*"], running) == ["Agent-001", "SmaStrike-002"]
    assert to_restart(["Off-001"], running) == []
