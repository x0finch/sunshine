"""The retired version 1 path: its rows are listed, never run, and nothing puts one live."""

from __future__ import annotations

import dataclasses
from datetime import datetime
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.supervisor.strategies import RegistrationRow, Strategy, StrategyBook, plan
from tests.test_supervisor import NOW, SoftPasskey

CONFIG = {
    "strategy_id": "SmaStrike-001",
    "settings_file": "strategy.sma_strike.yaml",
    "risk_file": "risk.yaml",
}


def retired(**over: Any) -> Strategy:
    """A row the version 1 console left behind, as it was when last put live."""
    base = Strategy(
        "SmaStrike-001",
        "sma",
        "arb.runtime.host:OptionSellerHost",
        "arb.runtime.host:HostConfig",
        dict(CONFIG),
        "aa" * 32,
        True,
        "cd" * 32,
        "rule",
    )
    return dataclasses.replace(base, **over)


class Tables:
    def __init__(self, *rows: Strategy) -> None:
        self.by_id = {s.id: s for s in rows}

    def rows(self) -> list[Strategy]:
        return list(self.by_id.values())

    def set_public_key(self, sid: str, public_key: str) -> None:
        self.by_id[sid] = dataclasses.replace(self.by_id[sid], item_public_key=public_key)

    def set_enabled(
        self,
        sid: str,
        enabled: bool,
        approved_hash: str | None,
        registration: str | None,
        env: str | None = None,
    ) -> None:
        current = self.by_id[sid]
        self.by_id[sid] = dataclasses.replace(
            current,
            enabled=enabled,
            approved_hash=approved_hash,
            approved_registration=registration or current.approved_registration,
            env=env or current.env,
        )


class Registrations:
    def __init__(self) -> None:
        self.rows: list[RegistrationRow] = []

    def after(self, pos: int) -> list[RegistrationRow]:
        return [r for r in self.rows if r.pos > pos]


class Used:
    def __init__(self) -> None:
        self.ids: set[str] = set()

    def used(self, rid: str) -> bool:
        return rid in self.ids

    def mark_used(self, rid: str, expires_at: datetime) -> None:
        self.ids.add(rid)


def registration_v1(s: Strategy, action: str) -> dict[str, Any]:
    return {
        "version": 1,
        "type": "strategy_registration",
        "action": action,
        "strategy": s.id,
        "subaccount": s.subaccount,
        "item_public_key": s.item_public_key,
        "config_hash": "cd" * 32,
        "nonce": "0f" * 16,
        "expires_at": "2026-12-08T09:10:00Z",
    }


def test_a_retired_row_never_runs_and_a_version_1_registration_puts_nothing_live(
    caplog: pytest.LogCaptureFixture,
) -> None:
    tables, regs, p = Tables(retired()), Registrations(), SoftPasskey()
    book = StrategyBook(tables, regs, Used(), lambda sid: "aa" * 32, p.config, lambda: NOW)
    # Left enabled and approved by the version 1 console: still not run.
    assert book.tick() == {}
    off = retired(enabled=False, approved_hash=None)
    tables.by_id[off.id] = off
    body = registration_v1(off, "enable")
    rid = body_hash(body)
    regs.rows.append(RegistrationRow(1, rid, body, p.approve(rid)))
    assert book.tick() == {}
    assert not tables.by_id["SmaStrike-001"].enabled
    assert "version 1 is retired" in caplog.text


def test_plan_restarts_a_child_whose_approved_manifest_changed() -> None:
    a = retired(id="A-1", kind="agent", approved_hash="01" * 32)
    b = retired(id="B-1", kind="agent", approved_hash="02" * 32)
    stops, starts = plan({"A-1": a, "B-1": b}, {"A-1": "old", "Gone-1": "x"})
    assert stops == ["A-1", "Gone-1"]
    assert [s.id for s in starts] == ["A-1", "B-1"]
    assert plan({"A-1": a}, {"A-1": a.run_hash()}) == ([], [])
    # The same manifest enabled again for the other environment restarts it too.
    live = dataclasses.replace(a, env="live")
    assert plan({"A-1": live}, {"A-1": a.run_hash()}) == (["A-1"], [live])
