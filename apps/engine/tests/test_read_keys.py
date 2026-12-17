"""Each strategy's read-only key: the library key its human's enable names.

These drive the supervisor's key library and read keys as its loop does, with a fake venue.
What an outsider sees is the key a strategy's process is handed, the status the console reads,
which strategies stop, and the alerts.
"""

from __future__ import annotations

import dataclasses
from datetime import timedelta
from typing import Any

import pytest

from arb.okx_rest import ANSWERED_ENV, DeadKey
from arb.supervisor.readkeys import ReadKeys
from arb.supervisor.strategies import Strategy
from tests.test_key_library import NOW, Supervisor, Venue, add_request, remove_request, supervisor

UID = "448811"
API_KEY = "read-api-key-0001"


class EnvVenue(Venue):
    """The venue's answer with the environment whose endpoint answered, as the supervisor's
    check (`key_config_either_env`) adds it."""

    def __init__(self, env: str = "demo", **kw: Any) -> None:
        super().__init__(**kw)
        self.env = env

    def config(self, key: Any) -> Any:
        answer = super().config(key)
        return {**answer, ANSWERED_ENV: self.env} if isinstance(answer, dict) else answer


@dataclasses.dataclass
class World:
    s: Supervisor
    keys: ReadKeys
    strategies: dict[str, Strategy]
    clock: list[Any]

    @property
    def venue(self) -> EnvVenue:
        assert isinstance(self.s.venue, EnvVenue)
        return self.s.venue

    def add(self, api_key: str = API_KEY, nonce: str = "1" * 32) -> str:
        request = add_request(api_key, nonce=nonce)
        self.s.ask(request)
        self.s.intake.tick()
        kid: str = request["body"]["key_id"]
        assert self.s.status(kid)["state"] == "stored"  # type: ignore[index]
        return kid

    def enable(self, sid: str, kid: str, uid: str = UID, env: str = "demo") -> str | None:
        """What the strategy book does with an enable: ask, and on no refusal apply it."""
        refusal = self.keys.enable_refusal(sid, kid, uid, env)
        if refusal is None:
            self.strategies[sid] = Strategy(
                sid, "aa" * 32, True, "01" * 32, "agent", "agent-a", "r" * 64, env, kid, uid
            )
        return refusal

    def later(self, by: timedelta) -> None:
        self.clock[0] += by


@pytest.fixture
def w() -> World:
    clock = [NOW]
    s = supervisor(EnvVenue())
    strategies: dict[str, Strategy] = {}
    keys = ReadKeys(
        s.tables,
        s.store,
        lambda: list(strategies.values()),
        lambda: clock[0],
        s.venue.config,
        s.alerts.append,
    )
    s.library.read_keys = keys
    return World(s, keys, strategies, clock)


def test_an_enable_hands_the_strategys_process_the_read_key_it_names(w: World) -> None:
    kid = w.add()
    assert w.enable("Agent-001", kid) is None
    key = w.keys.read_key(w.strategies["Agent-001"])
    assert key is not None and key.api_key == API_KEY
    assert w.s.status(kid)["bound"] == {"strategy": "Agent-001"}  # type: ignore[index]
    # Another strategy is handed nothing of it.
    other = dataclasses.replace(w.strategies["Agent-001"], id="Agent-002", read_key="ef" * 32)
    assert w.keys.read_key(other) is None


def test_one_read_key_serves_one_hosted_code_a_data_source_as_a_strategy(w: World) -> None:
    kid = w.add()
    # A data source's row in the strategy list: no item key, the read key its enable named.
    assert w.keys.enable_refusal("Funding-001", kid, UID, "demo") is None
    source = Strategy(
        "Funding-001", None, True, "02" * 32, "agent", "agent-a", "e" * 64, "demo", kid, UID
    )
    w.strategies[source.id] = source
    handed = w.keys.read_key(source)
    assert handed is not None and handed.api_key == API_KEY
    assert w.s.status(kid)["bound"] == {"strategy": "Funding-001"}  # type: ignore[index]
    # The key serves the source: no strategy is enabled with it, and it cannot be removed.
    assert w.enable("Agent-001", kid) == f"read key {kid[:12]} serves Funding-001"
    assert w.keys.removal_refusal(kid) == "密钥正在给已启用的策略 Funding-001 用：先停用该策略"
    # Another key of the same subaccount serves a strategy that trades it.
    other = w.add("read-api-key-0002", nonce="2" * 32)
    assert w.enable("Agent-001", other) is None
    w.keys.tick()
    assert w.s.status(kid)["bound"] == {"strategy": "Funding-001"}  # type: ignore[index]
    assert w.s.status(other)["bound"] == {"strategy": "Agent-001"}  # type: ignore[index]


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ("not in the library", "is not in the library"),
        ("other uid", "密钥不属于启用时写明的子账户（UID）"),
        ("other env", "密钥是模拟盘的，策略启用的是实盘"),
        ("can trade", "密钥可以交易"),
        ("venue silent", "OKX 没有应答密钥检查"),
        ("serves another", "serves Agent-002"),
    ],
)
def test_an_enable_whose_read_key_does_not_hold_is_refused(
    w: World, change: str, reason: str
) -> None:
    kid = w.add()
    uid, env, sid = UID, "demo", "Agent-001"
    if change == "not in the library":
        kid = "ef" * 32
    if change == "other uid":
        uid = "448899"
    if change == "other env":
        env = "live"
    if change == "can trade":
        w.venue.perm = "read_only,trade"
    if change == "venue silent":
        w.venue.perm = None
    if change == "serves another":
        assert w.enable("Agent-002", kid) is None
    refusal = w.enable(sid, kid, uid, env)
    assert refusal is not None and reason in refusal
    assert sid not in w.strategies


def test_a_key_serving_an_enabled_strategy_cannot_be_removed_until_it_is_taken_off(
    w: World,
) -> None:
    kid = w.add()
    w.enable("Agent-001", kid)
    w.s.ask(remove_request(kid))
    w.s.intake.tick()
    assert w.s.held_key(kid) is not None
    assert w.s.alerts[-1].endswith("\n密钥正在给已启用的策略 Agent-001 用：先停用该策略")
    # Taken off, the key is free again: the console shows it serving nothing.
    w.strategies["Agent-001"] = dataclasses.replace(w.strategies["Agent-001"], enabled=False)
    assert w.keys.tick() == []
    assert w.s.status(kid)["bound"] is None  # type: ignore[index]
    w.s.ask(remove_request(kid, nonce="e" * 32))
    w.s.intake.tick()
    assert w.s.held_key(kid) is None


def test_a_key_the_venue_no_longer_allows_stops_its_strategy_until_a_new_enable(
    w: World,
) -> None:
    kid = w.add()
    w.enable("Agent-001", kid)
    assert w.keys.tick() == []
    w.venue.dead = DeadKey("50113", "Invalid sign")
    # Asked again once an hour.
    w.later(timedelta(minutes=59))
    assert w.keys.tick() == []
    w.later(timedelta(minutes=1))
    assert w.keys.tick() == ["Agent-001"]
    status = w.s.status(kid)
    assert status is not None and status["state"] == "venue_refused"
    assert w.keys.read_key(w.strategies["Agent-001"]) is None
    assert "复查未通过" in w.s.alerts[-1]


def test_a_key_moved_to_another_account_is_taken_out_of_use(w: World) -> None:
    kid = w.add()
    w.enable("Agent-001", kid)
    w.keys.tick()
    w.venue.uid = "448899"
    w.later(timedelta(hours=1))
    assert w.keys.tick() == ["Agent-001"]
    assert w.keys.read_key(w.strategies["Agent-001"]) is None


def test_a_venue_that_does_not_answer_a_recheck_keeps_the_key_and_says_so_once(
    w: World,
) -> None:
    kid = w.add()
    w.enable("Agent-001", kid)
    w.keys.tick()
    w.venue.perm = None
    w.later(timedelta(hours=1))
    assert w.keys.tick() == []
    w.later(timedelta(hours=1))
    assert w.keys.tick() == []
    assert w.keys.read_key(w.strategies["Agent-001"]) is not None
    assert sum("无应答" in a for a in w.s.alerts) == 1


def test_a_strategy_enabled_for_another_environment_than_its_key_is_handed_nothing(
    w: World,
) -> None:
    kid = w.add()
    w.enable("Agent-001", kid)
    live = dataclasses.replace(w.strategies["Agent-001"], env="live")
    assert w.keys.read_key(live) is None
