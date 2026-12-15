"""A strategy's lifecycle, driven as the supervisor's loop drives it: a human's signed
registrations and the signer's receipts go in through the strategy book, the processes are a
fake launcher, the clock is fake. What an outsider sees is what started and stopped, what was
stored and what was told."""

from __future__ import annotations

import itertools
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest

from arb.supervisor.__main__ import StrategyProcesses
from arb.supervisor.lifecycle import (
    CONTRACT,
    TRANSITIONS,
    Event,
    Lifecycle,
    MemoryLifecycleTables,
    Moved,
    Record,
    State,
)
from arb.supervisor.strategies import Strategy
from tests.test_agent_strategies import World, manifest
from tests.test_agent_strategies import w as w  # the fixture
from tests.test_supervisor import NOW

SID = "Agent-001"


@dataclass
class FakeProcesses:
    """The launchers: what was started and stopped, and which processes exited."""

    calls: list[tuple[str, ...]] = field(default_factory=list)
    exits: dict[str, str] = field(default_factory=dict)

    def start(self, strategy: Strategy) -> None:
        assert strategy.approved_hash is not None
        self.calls.append(("start", strategy.id, strategy.approved_hash))

    def stop(self, strategy: str) -> None:
        self.exits.pop(strategy, None)
        self.calls.append(("stop", strategy))

    def exited(self, strategy: str) -> str | None:
        return self.exits.get(strategy)


@dataclass
class FakeBeats:
    at: dict[str, datetime] = field(default_factory=dict)

    def beats(self) -> Mapping[str, datetime]:
        return dict(self.at)


@dataclass
class Loop:
    """The supervisor's loop over one world: book, lifecycle, launcher, beats and clock."""

    w: World
    tables: MemoryLifecycleTables = field(default_factory=MemoryLifecycleTables)
    procs: FakeProcesses = field(default_factory=FakeProcesses)
    beats: FakeBeats = field(default_factory=FakeBeats)
    now: list[datetime] = field(default_factory=lambda: [NOW])
    told: list[str] = field(default_factory=list)
    life: Lifecycle | None = None

    def __post_init__(self) -> None:
        self.boot()

    def boot(self) -> None:
        """A fresh supervisor over the same stored state."""
        self.life = Lifecycle(
            self.tables, self.procs, self.beats, lambda: self.now[0], self.told.append
        )

    def tick(self, key_refused: tuple[str, ...] = ()) -> State:
        assert self.life is not None
        self.life.tick(self.w.db.rows(), self.w.book.tick(), key_refused)
        return self.state()

    def state(self) -> State:
        r = self.tables.current.get(SID)
        return "draft" if r is None else r.state

    def later(self, seconds: float) -> None:
        self.now[0] += timedelta(seconds=seconds)

    def beat(self) -> None:
        self.beats.at[SID] = self.now[0]

    def moves(self) -> list[tuple[str, str, str]]:
        return [(m.from_state, m.to_state, m.event) for m in self.tables.moves]

    def take_calls(self) -> list[tuple[str, ...]]:
        calls, self.procs.calls = self.procs.calls, []
        return calls


def approve(w: World, m: dict[str, Any], decision: str | None = "applied", **over: Any) -> str:
    w.propose(m)
    return w.sign(w.registration("enable", m, **over), decision=decision)


@pytest.fixture
def loop(w: World) -> Loop:
    return Loop(w)


def test_a_strategy_starts_on_its_approval_and_runs_from_its_first_heartbeat(loop: Loop) -> None:
    m = manifest()
    loop.w.propose(m)
    assert loop.tick() == "draft"
    assert loop.take_calls() == []
    approve(loop.w, m)
    assert loop.tick() == "starting"
    assert loop.moves() == [("draft", "starting", "approved")]
    h = loop.w.db.by_id[SID].approved_hash
    assert loop.take_calls() == [("stop", SID), ("start", SID, h)]
    # A beat older than the start is not its heartbeat.
    loop.beats.at[SID] = NOW - timedelta(seconds=1)
    loop.later(1)
    assert loop.tick() == "starting"
    loop.beat()
    assert loop.tick() == "running"
    assert loop.take_calls() == []
    stored = loop.tables.current[SID]
    assert (stored.version, stored.entered_at) == (h, loop.now[0])
    assert loop.moves() == [("draft", "starting", "approved"), ("starting", "running", "heartbeat")]


def test_the_guard_into_starting_is_the_signers_word_on_the_applied_enable(loop: Loop) -> None:
    m = manifest()
    rid = approve(loop.w, m, decision=None)
    # Applied by the supervisor, nothing decided by the signer: nothing starts.
    assert loop.tick() == "draft"
    loop.w.receipts.decide(rid, SID, "held", hold_ends="2026-12-08T09:00:10Z")
    assert loop.tick() == "starting"


@pytest.mark.parametrize("decision", ["undone", "refused"])
def test_an_enable_the_signer_undid_or_refused_never_starts(loop: Loop, decision: str) -> None:
    approve(loop.w, manifest(), decision=decision)
    assert loop.tick() == "draft"
    assert loop.take_calls() == []


def running(loop: Loop) -> str:
    approve(loop.w, manifest())
    loop.tick()
    loop.later(1)
    loop.beat()
    assert loop.tick() == "running"
    loop.take_calls()
    h = loop.w.db.by_id[SID].approved_hash
    assert h is not None
    return h


def test_a_crashed_process_restarts_after_its_backoff_and_backs_off_further_each_time(
    loop: Loop,
) -> None:
    h = running(loop)
    loop.procs.exits[SID] = f"{SID}/warden exited with 1"
    assert loop.tick() == "restarting"
    assert loop.take_calls() == [("stop", SID)]
    stored = loop.tables.current[SID]
    assert stored.restart_at == loop.now[0] + timedelta(seconds=5)
    assert loop.tables.moves[-1].detail == f"{SID}/warden exited with 1"
    assert loop.told == [f"⚠️ <b>{SID}</b> 进程退出（{SID}/warden exited with 1），5 秒后重启"]
    loop.later(4)
    assert loop.tick() == "restarting"
    assert loop.take_calls() == []
    loop.later(1)
    assert loop.tick() == "starting"
    assert loop.take_calls() == [("stop", SID), ("start", SID, h)]
    # It keeps exiting before its first heartbeat: the wait doubles up to five minutes.
    waits = []
    for _ in range(8):
        loop.procs.exits[SID] = f"{SID} exited with 1"
        assert loop.tick() == "restarting"
        r = loop.tables.current[SID]
        assert r.restart_at is not None
        waits.append(int((r.restart_at - loop.now[0]).total_seconds()))
        loop.now[0] = r.restart_at
        assert loop.tick() == "starting"
    assert waits == [10, 20, 40, 80, 160, 300, 300, 300]
    # Half an hour without an exit and the next one waits five seconds again.
    loop.later(1)
    loop.beat()
    assert loop.tick() == "running"
    loop.later(31 * 60)
    loop.beat()
    loop.procs.exits[SID] = f"{SID} exited with 1"
    assert loop.tick() == "restarting"
    r = loop.tables.current[SID]
    assert r.restart_at == loop.now[0] + timedelta(seconds=5)


@dataclass
class RefusingHosted:
    """A machine that cannot confine hosted code: every start starts nothing."""

    def is_hosted(self, strategy: Strategy) -> bool:
        return True

    def start(self, strategy: Strategy) -> str | None:
        return "hosted mode refused: no cgroups"

    def stop(self, strategy: str) -> None:
        pass


def test_a_strategy_this_machine_refuses_to_start_backs_off_instead_of_waiting_forever(
    w: World,
) -> None:
    nothing = SimpleNamespace(exited=lambda _: None, stop=lambda _: None)
    procs = StrategyProcesses(nothing, RefusingHosted(), nothing, lambda _: None, {}, {})  # type: ignore[arg-type]
    loop = Loop(w, procs=procs)  # type: ignore[arg-type]
    approve(w, manifest())
    assert loop.tick() == "starting"
    # Nothing runs, so no heartbeat will come: the refusal is told as an exit.
    assert loop.tick() == "restarting"
    assert loop.tables.moves[-1].detail == "not started: hosted mode refused: no cgroups"
    loop.later(5)
    assert loop.tick() == "starting"
    assert loop.tick() == "restarting"


def test_a_stop_cut_short_by_a_supervisor_restart_is_finished_on_the_next_pass(
    loop: Loop,
) -> None:
    running(loop)
    # The supervisor stored stopping and died before it stored off.
    record = loop.tables.current[SID]
    loop.tables.current[SID] = replace(record, state="stopping")
    loop.boot()
    assert loop.tick() == "off"
    assert loop.take_calls() == [("stop", SID)]
    assert loop.moves()[-1] == ("stopping", "off", "stopped")


def test_a_lost_heartbeat_restarts_the_strategy(loop: Loop) -> None:
    running(loop)
    loop.later(120)
    assert loop.tick() == "running"
    loop.later(1)
    assert loop.tick() == "restarting"
    assert loop.take_calls() == [("stop", SID)]
    assert loop.moves()[-1] == ("running", "restarting", "beat_lost")
    assert "心跳中断" in loop.told[-1]


def test_a_refused_read_key_restarts_the_strategy(loop: Loop) -> None:
    running(loop)
    assert loop.tick(key_refused=(SID,)) == "restarting"
    assert loop.take_calls() == [("stop", SID)]
    assert "只读密钥被拒" in loop.told[-1]


def test_a_newer_versions_approval_stops_the_old_process_and_starts_the_new(loop: Loop) -> None:
    h1 = running(loop)
    v2 = manifest(description="Sells one call, now two weeks out.")
    loop.w.propose(v2)
    # Submitted, not approved: the approved one keeps running.
    assert loop.tick() == "running"
    assert loop.take_calls() == []
    loop.w.sign(loop.w.registration("enable", v2))
    assert loop.tick() == "starting"
    h2 = loop.w.db.by_id[SID].approved_hash
    assert h2 != h1
    assert loop.take_calls() == [("stop", SID), ("start", SID, h2)]
    assert loop.tables.moves[-1].version == h2
    assert loop.tables.current[SID].version == h2


def test_a_newer_version_the_signer_has_not_decided_keeps_the_old_one_running(loop: Loop) -> None:
    # The supervisor can read the human's enable before the signer has held it: the version
    # running keeps running until the signer decides, and is never taken off in between.
    h1 = running(loop)
    v2 = manifest(description="Sells one call, now two weeks out.")
    loop.w.propose(v2)
    rid = loop.w.sign(loop.w.registration("enable", v2), decision=None)
    assert loop.tick() == "running"
    assert loop.take_calls() == []
    loop.w.receipts.decide(rid, SID, "held")
    assert loop.tick() == "starting"
    h2 = loop.w.db.by_id[SID].approved_hash
    assert h2 != h1
    assert loop.take_calls() == [("stop", SID), ("start", SID, h2)]
    assert loop.moves()[-1] == ("running", "starting", "newer_approval")


def test_a_newer_version_the_signer_refused_takes_the_strategy_off(loop: Loop) -> None:
    running(loop)
    v2 = manifest(description="Sells one call, now two weeks out.")
    loop.w.propose(v2)
    rid = loop.w.sign(loop.w.registration("enable", v2), decision=None)
    assert loop.tick() == "running"
    loop.w.receipts.decide(rid, SID, "refused")
    assert loop.tick() == "off"
    assert loop.moves()[-2:] == [
        ("running", "stopping", "withdrawn"),
        ("stopping", "off", "stopped"),
    ]


def test_a_take_off_and_an_enable_for_live_in_one_pass_restart_it_in_live(loop: Loop) -> None:
    h = running(loop)
    loop.w.sign(loop.w.registration("disable", manifest()))
    loop.w.sign(loop.w.registration("enable", manifest(), env="live", nonce="56" * 16))
    assert loop.tick() == "starting"
    assert loop.take_calls() == [("stop", SID), ("start", SID, h)]
    assert loop.moves()[-1] == ("running", "starting", "newer_approval")
    assert loop.w.db.by_id[SID].env == "live"


def test_a_take_off_stops_the_strategy_and_an_approval_starts_it_again(loop: Loop) -> None:
    running(loop)
    loop.w.sign(loop.w.registration("disable", manifest()))
    assert loop.tick() == "off"
    assert loop.take_calls() == [("stop", SID)]
    assert loop.moves()[-2:] == [
        ("running", "stopping", "withdrawn"),
        ("stopping", "off", "stopped"),
    ]
    assert loop.tick() == "off"
    loop.w.sign(loop.w.registration("enable", manifest(), nonce="78" * 16))
    assert loop.tick() == "starting"
    assert loop.moves()[-1] == ("off", "starting", "approved")


@pytest.mark.parametrize("decision", ["undone", "refused"])
def test_an_approval_undone_or_refused_after_it_started_stops_it_even_mid_restart(
    loop: Loop, decision: str
) -> None:
    approve(loop.w, manifest(), decision="held")
    assert loop.tick() == "starting"
    rid = loop.w.db.by_id[SID].approved_registration
    assert rid is not None
    loop.procs.exits[SID] = f"{SID} exited with 1"
    assert loop.tick() == "restarting"
    loop.take_calls()
    loop.w.receipts.decide(rid, SID, decision)
    assert loop.tick() == "off"
    assert loop.take_calls() == [("stop", SID)]
    loop.later(600)
    assert loop.tick() == "off"
    assert loop.take_calls() == []


def test_a_restarted_supervisor_starts_what_ran_and_keeps_a_backoff_it_was_in(loop: Loop) -> None:
    h = running(loop)
    loop.boot()
    assert loop.tick() == "starting"
    assert loop.take_calls() == [("stop", SID), ("start", SID, h)]
    assert loop.moves()[-1] == ("running", "starting", "supervisor_started")
    loop.procs.exits[SID] = f"{SID} exited with 1"
    assert loop.tick() == "restarting"
    loop.boot()
    assert loop.tick() == "restarting"
    loop.later(5)
    assert loop.tick() == "starting"


def test_a_strategy_approved_before_the_lifecycle_existed_starts_from_off(loop: Loop) -> None:
    approve(loop.w, manifest())
    loop.w.book.tick()
    loop.w.sign(loop.w.registration("disable", manifest()))
    loop.w.book.tick()
    # Nothing stored: approved once and taken off, it is off, and nothing moves.
    loop.tick()
    assert (loop.tables.moves, loop.procs.calls) == ([], [])
    loop.w.sign(loop.w.registration("enable", manifest(), nonce="9a" * 16))
    assert loop.tick() == "starting"
    assert loop.moves() == [("off", "starting", "approved")]


STATES: list[State] = [s["id"] for s in CONTRACT["states"]]
EVENTS: list[Event] = list(CONTRACT["events"])
UNLISTED = [(s, e) for s, e in itertools.product(STATES, EVENTS) if (s, e) not in TRANSITIONS]


@pytest.mark.parametrize(("state", "event"), UNLISTED)
def test_an_event_the_contract_does_not_list_for_a_state_changes_nothing(
    state: State, event: Event
) -> None:
    tables, procs, told = MemoryLifecycleTables(), FakeProcesses(), []
    record = Record(SID, state, NOW, "ab" * 32, "cd" * 32, NOW + timedelta(seconds=5), (NOW,))
    tables.current[SID] = record
    life = Lifecycle(tables, procs, FakeBeats(), lambda: NOW, told.append)
    life.tick([], {})
    wanted = Strategy(SID, "aa" * 32, True, "ab" * 32, "agent", "agt", "cd" * 32)
    assert life.fire(record, event, None, wanted) is False
    assert (tables.current[SID], tables.moves, procs.calls, told) == (record, [], [], [])


def test_the_contract_lists_every_move_the_issue_names() -> None:
    assert sorted((s, e, t.to) for (s, e), t in TRANSITIONS.items()) == sorted(
        [
            ("draft", "approved", "starting"),
            ("off", "approved", "starting"),
            ("starting", "heartbeat", "running"),
            ("starting", "exited", "restarting"),
            ("running", "exited", "restarting"),
            ("starting", "key_refused", "restarting"),
            ("running", "key_refused", "restarting"),
            ("running", "beat_lost", "restarting"),
            ("restarting", "backoff_ended", "starting"),
            ("running", "newer_approval", "starting"),
            ("starting", "newer_approval", "starting"),
            ("running", "supervisor_started", "starting"),
            ("starting", "supervisor_started", "starting"),
            ("starting", "withdrawn", "stopping"),
            ("running", "withdrawn", "stopping"),
            ("restarting", "withdrawn", "stopping"),
            ("stopping", "stopped", "off"),
        ]
    )
    # Every way into starting is guarded by `runs`, exactly as strict as before (#93).
    assert all(t.guard == "runs" for t in TRANSITIONS.values() if t.to == "starting")


def test_every_transition_is_stored_with_its_reason_and_time(loop: Loop) -> None:
    running(loop)
    loop.later(3)
    loop.procs.exits[SID] = f"{SID}/egress exited with 2"
    loop.tick()
    last = loop.tables.moves[-1]
    assert last == Moved(
        SID,
        "running",
        "restarting",
        "exited",
        f"{SID}/egress exited with 2",
        loop.tables.current[SID].version,
        loop.now[0],
    )
