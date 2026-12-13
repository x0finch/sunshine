"""Limits set on the strategy's parameter page (#77 item 17), as the supervisor takes them.

A lowering applies at once, signed or not; a raise needs the human's passkey and waits out the
hold, with undo; no value passes the risk file's cap.
"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

import pytest

from arb.config import CONFIG_DIR, load_risk
from arb.items.codec import body_hash
from arb.supervisor.held import SignedRow
from arb.supervisor.limits import EngineLimits
from tests.test_closes import Outcomes, Rows
from tests.test_strategies import Used
from tests.test_supervisor import NOW, SoftPasskey

HOLD = timedelta(seconds=10)
STRATEGY = "SmaStrike-002"
CAPS = load_risk(CONFIG_DIR / "risk.yaml").limits


class Limits:
    """`strategy_limits` in the main database."""

    def __init__(self) -> None:
        self.values: dict[tuple[str, str], Decimal] = {}

    def in_force(self, strategy: str) -> dict[str, Decimal]:
        return {limit: v for (s, limit), v in self.values.items() if s == strategy}

    def set(self, strategy: str, limit: str, value: Decimal, request: str) -> None:
        self.values[(strategy, limit)] = value


@dataclasses.dataclass
class World:
    rows: Rows
    limits: Limits
    passkey: SoftPasskey
    alerts: list[str]
    outcomes: Outcomes
    clock: list[datetime]
    engine: EngineLimits = dataclasses.field(init=False)

    def __post_init__(self) -> None:
        self.engine = EngineLimits(
            self.rows,
            self.rows,
            self.limits,
            CAPS,
            Used(),
            self.passkey.config,
            HOLD,
            lambda s: s == STRATEGY,
            lambda: self.clock[0],
            self.alerts.append,
            self.outcomes,
        )

    def change(self, limit: str, value: str, signed: bool = True, **over: Any) -> str:
        body = {
            "version": 2,
            "type": "limit_change",
            "strategy": STRATEGY,
            "limit": limit,
            "value": value,
            "nonce": f"{len(self.rows.rows):032x}",
            "expires_at": _at(self.clock[0] + timedelta(minutes=10)),
        } | over
        rid = body_hash(body)
        assertion = self.passkey.approve(rid) if signed else {}
        self.rows.rows.append(SignedRow(len(self.rows.rows) + 1, rid, body, assertion))
        return rid

    def later(self, by: timedelta) -> None:
        self.clock[0] += by

    def outcome(self, rid: str) -> tuple[str, str | None]:
        [found] = [(o, r) for i, _, o, r in self.outcomes.rows if i == rid]
        return found


def _at(t: datetime) -> str:
    return t.isoformat().replace("+00:00", "Z")


@pytest.fixture
def w() -> World:
    return World(Rows(), Limits(), SoftPasskey(), [], Outcomes(), [NOW])


def test_a_lowering_applies_at_once_without_a_signature(w: World) -> None:
    rid = w.change("max_orders_per_day", "10", signed=False)
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {"max_orders_per_day": Decimal(10)}
    assert w.outcome(rid) == ("applied", None)


def test_a_raise_needs_the_passkey(w: World) -> None:
    w.limits.set(STRATEGY, "max_orders_per_day", Decimal(10), "earlier")
    rid = w.change("max_orders_per_day", "20", signed=False)
    w.engine.tick()
    w.later(HOLD * 2)
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {"max_orders_per_day": Decimal(10)}
    assert w.outcome(rid) == ("refused", "a raise needs the passkey")


def test_a_signed_raise_waits_out_its_hold_and_can_be_undone_in_it(w: World) -> None:
    w.limits.set(STRATEGY, "max_leverage", Decimal("1"), "earlier")
    undone = w.change("max_leverage", "1.5")
    w.engine.tick()
    assert w.engine.holds(undone)
    w.rows.undos.add(undone)
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {"max_leverage": Decimal(1)}
    raised = w.change("max_leverage", "1.5")
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {"max_leverage": Decimal(1)}
    w.later(HOLD + timedelta(seconds=1))
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {"max_leverage": Decimal("1.5")}
    assert (w.outcome(undone)[0], w.outcome(raised)[0]) == ("undone", "applied")


def test_no_value_passes_the_risk_files_cap_even_signed(w: World) -> None:
    rid = w.change("max_leverage", "3")
    assert Decimal(CAPS.max_leverage) < 3
    w.engine.tick()
    w.later(HOLD * 2)
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {}
    assert w.outcome(rid)[0] == "refused" and "above its cap" in str(w.outcome(rid)[1])


def test_a_change_read_after_it_expired_is_never_applied(w: World) -> None:
    rid = w.change("max_orders_per_day", "5", signed=False)
    w.later(timedelta(minutes=11))
    w.engine.tick()
    assert w.limits.in_force(STRATEGY) == {}
    # Nobody is waiting on it any more: it is passed over without a word.
    assert w.outcomes.rows == [] and w.alerts == []
    assert rid


def test_a_change_for_a_strategy_not_put_live_is_refused(w: World) -> None:
    rid = w.change("max_orders_per_day", "5", signed=False, strategy="Other-001")
    w.engine.tick()
    assert w.limits.values == {}
    assert w.outcome(rid)[0] == "refused"
