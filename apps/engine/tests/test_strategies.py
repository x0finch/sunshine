from __future__ import annotations

import dataclasses
from datetime import datetime
from typing import Any

import pytest

from arb.control.approvals import ApprovalService, BadRequest
from arb.items.codec import body_hash
from arb.supervisor.strategies import RegistrationRow, Strategy, StrategyBook, plan
from tests.test_control_approvals import FakeTables
from tests.test_supervisor import NOW, SoftPasskey

CONFIG = {
    "strategy_id": "New-001",
    "settings_file": "strategy.sma_strike.yaml",
    "risk_file": "risk.yaml",
}


def strategy(**over: Any) -> Strategy:
    base = Strategy(
        "New-001",
        "new",
        "arb.runtime.host:OptionSellerHost",
        "arb.runtime.host:HostConfig",
        dict(CONFIG),
        None,
        False,
        None,
    )
    return dataclasses.replace(base, **over)


class Tables:
    def __init__(self, *rows: Strategy) -> None:
        self.by_id = {s.id: s for s in rows}

    def rows(self) -> list[Strategy]:
        return list(self.by_id.values())

    def save(self, s: Strategy) -> None:
        old = self.by_id.get(s.id)
        self.by_id[s.id] = (
            dataclasses.replace(
                s,
                item_public_key=old.item_public_key,
                enabled=old.enabled,
                approved_hash=old.approved_hash,
            )
            if old
            else s
        )

    def set_public_key(self, sid: str, public_key: str) -> None:
        self.by_id[sid] = dataclasses.replace(self.by_id[sid], item_public_key=public_key)

    def set_enabled(self, sid: str, enabled: bool, approved_hash: str | None) -> None:
        self.by_id[sid] = dataclasses.replace(
            self.by_id[sid], enabled=enabled, approved_hash=approved_hash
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


def registration(s: Strategy, action: str, **over: Any) -> dict[str, Any]:
    body = {
        "version": 1,
        "type": "strategy_registration",
        "action": action,
        "strategy": s.id,
        "subaccount": s.subaccount,
        "item_public_key": s.item_public_key,
        "config_hash": s.config_hash(),
        "nonce": "0f" * 16,
        "expires_at": "2026-12-08T09:10:00Z",
    }
    body.update(over)
    return body


def setup() -> tuple[Tables, Registrations, StrategyBook, SoftPasskey]:
    tables, regs, p = Tables(strategy()), Registrations(), SoftPasskey()
    book = StrategyBook(tables, regs, Used(), lambda sid: "aa" * 32, p.config, lambda: NOW)
    return tables, regs, book, p


def add(regs: Registrations, body: dict[str, Any], p: SoftPasskey) -> str:
    rid = body_hash(body)
    regs.rows.append(RegistrationRow(len(regs.rows) + 1, rid, body, p.approve(rid)))
    return rid


def test_runs_a_strategy_only_after_a_human_approves_its_exact_configuration() -> None:
    tables, regs, book, p = setup()
    assert book.tick() == {}
    s = tables.by_id["New-001"]
    assert s.item_public_key == "aa" * 32
    add(regs, registration(s, "enable"), SoftPasskey())
    add(regs, registration(s, "enable", nonce="01" * 16, expires_at="2026-12-08T10:00:00Z"), p)
    add(regs, registration(s, "enable", nonce="02" * 16, config_hash="00" * 32), p)
    assert book.tick() == {}
    add(regs, registration(s, "enable", nonce="03" * 16), p)
    assert list(book.tick()) == ["New-001"]
    # An edit after approval stops it until a human approves the new configuration.
    tables.save(strategy(config={**CONFIG, "watch_strikes_per_side": 5}))
    assert book.tick() == {}
    s = tables.by_id["New-001"]
    add(regs, registration(s, "enable", nonce="04" * 16), p)
    assert list(book.tick()) == ["New-001"]
    add(regs, registration(s, "disable", nonce="05" * 16), p)
    assert book.tick() == {}
    assert not tables.by_id["New-001"].enabled


def test_plan_restarts_a_child_whose_approved_configuration_changed() -> None:
    a = strategy()
    b = strategy(id="B-1", config={**CONFIG, "strategy_id": "B-1"})
    stops, starts = plan({"New-001": a, "B-1": b}, {"New-001": "old", "Gone-1": "x"})
    assert stops == ["New-001", "Gone-1"]
    assert [s.id for s in starts] == ["New-001", "B-1"]
    assert plan({"New-001": a}, {"New-001": a.config_hash()}) == ([], [])


def test_control_api_saves_only_hostable_configurations_and_relays_registrations() -> None:
    items = FakeTables()
    configs = Tables()
    api = ApprovalService(items, configs)
    good = {
        "id": "New-001",
        "subaccount": "new",
        "strategy_path": "arb.runtime.host:OptionSellerHost",
        "config": CONFIG,
    }
    for bad in (
        {**good, "strategy_path": "evil:Thing"},
        {**good, "config": {**CONFIG, "strategy_id": "Other"}},
        {**good, "config": {**CONFIG, "risk_file": "../../etc/passwd"}},
        {**good, "config": {**CONFIG, "risk_file": "missing.yaml"}},
        {**good, "config": {**CONFIG, "simulated": True}},
    ):
        with pytest.raises(BadRequest):
            api.save_strategy(bad)
    api.save_strategy(good)
    configs.set_public_key("New-001", "aa" * 32)
    [listed] = api.list_strategies()
    assert listed["configHash"] == configs.by_id["New-001"].config_hash()
    s = configs.by_id["New-001"]
    p = SoftPasskey()
    body = registration(s, "enable")
    with pytest.raises(BadRequest):
        stale = registration(s, "enable", config_hash="00" * 32)
        api.register(
            {
                "registration": {"id": body_hash(stale), "body": stale},
                "assertion": p.approve(body_hash(stale)),
            }
        )
    rid = body_hash(body)
    api.register({"registration": {"id": rid, "body": body}, "assertion": p.approve(rid)})
    assert items.registrations == [rid]
