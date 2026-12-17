"""A data source from a human's signed enable to its processes, and back off again.

Driven as the supervisor's loop drives it: the rows the console writes go in, the supervisor's
own held requests, strategy book, lifecycle, process list and launchers do the rest. A source's
three children are started from exactly what the launcher hands each: the real egress proxy,
the real source warden and the real runner's loop over the bundle's code. What is stood in for
is the outside world: the databases' rows, Telegram, the venue, the clock, and the kernel's
confinement of the code (which needs root, and is tested in the image by `arb.hosted.selftest`).
"""

from __future__ import annotations

import dataclasses
import functools
import html
import json
import os
import sys
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar

import pytest

from arb.hosted import source as source_warden
from arb.hosted.egress import Egress, allowed_hosts
from arb.items.codec import body_hash
from arb.store.warden_tables import MemoryWardenTables, Press
from arb.supervisor import sandbox
from arb.supervisor.__main__ import StrategyProcesses
from arb.supervisor.envelope import ApiKey
from arb.supervisor.held import SignedRow
from arb.supervisor.hosted import HostedLauncher, SourceLauncher
from arb.supervisor.lifecycle import Lifecycle, MemoryLifecycleTables
from arb.supervisor.procs import Supervisor
from arb.supervisor.sources import SourceEnables
from arb.supervisor.strategies import Strategy
from sunshine import source as runner
from sunshine.wire import ask as ask_socket
from tests.hosted_node import temporary_directory
from tests.test_agent_strategies import (
    KeyLibrary,
    MainDb,
    SignerReceipts,
    SupervisorReads,
    book_of,
    manifest,
)
from tests.test_agent_strategies import World as StrategyWorld
from tests.test_presses import Outcomes
from tests.test_strategies import Registrations, Used
from tests.test_strategy_env import FakeOkx, Groups
from tests.test_strategy_env import at_okx as at_okx  # the fixtures
from tests.test_strategy_env import okx as okx
from tests.test_supervisor import NOW, FakeProcess, SoftPasskey

SID = "Funding-001"
HOLD = timedelta(seconds=10)
READ_KEY, UID = "cd" * 32, "448811"

# A source as an agent would submit it: it reads, reports, and has commands of its own.
CODE = """
import os

import sunshine
from sunshine.commands import Command, Reply
from sunshine.wire import ask


class Funding:
    INTERFACE_VERSION = 3

    def __init__(self, settings):
        self.asset = settings["asset"]
        self.reads = 0

    def read(self):
        self.reads += 1
        return {
            "version": 1,
            "summary": f"{self.asset} 资金费率，第 {self.reads} 次读取",
            "metrics": [{"name": "读取次数", "value": self.reads, "kind": "count"}],
        }

    def commands(self):
        return [Command("alert", "发一条提醒"), Command("order", "试着下单")]

    def on_command(self, command, data):
        if command == "alert":
            return Reply("已提醒" if sunshine.notify(f"{self.asset} 资金费率转负") else "没发出去")
        socket = os.path.join(os.environ["HOSTED_SANDBOX"], "sock", "orders.sock")
        order = {"instrument": "BTC-USD-SWAP", "side": "buy", "size": "1", "price": "90000"}
        request = {
            "version": 2,
            "type": "order_request",
            "strategy": "Funding-001",
            "request_id": "open-0001",
            "action": {"kind": "open", "order": order},
        }
        return Reply(ask(socket, {"op": "order", "request": request}, 5)["detail"])
"""
BUNDLE = {
    "version": 1,
    "type": "code_bundle",
    "files": {"funding.py": CODE, "settings.json": json.dumps({"asset": "BTC"})},
}


def source_manifest(**over: Any) -> dict[str, Any]:
    m: dict[str, Any] = {
        "version": 1,
        "type": "source_manifest",
        "id": SID,
        "title": "资金费率",
        "description": "每十分钟读一次资金费率。",
        "code": {
            "hash": body_hash(BUNDLE),
            "entry": "funding:Funding",
            "hosts": ["api.example.com"],
        },
        "run": {"every_secs": 600, "max_age_secs": 60},
    }
    m.update(over)
    return m


class Enables:
    """`source_enables` and `request_undos` in the item store, as the supervisor reads them."""

    def __init__(self) -> None:
        self.rows: list[SignedRow] = []
        self.undos: set[str] = set()

    def after(self, pos: int) -> list[SignedRow]:
        return [r for r in self.rows if r.pos > pos]

    def undone(self, ids: list[str]) -> set[str]:
        return self.undos & set(ids)


class Telegram:
    """The outbox a warden sends through: what it would have told the human."""

    said: ClassVar[list[str]] = []

    def __init__(self, *_: object) -> None:
        pass

    def start(self) -> None:
        pass

    def message(self, text: str) -> None:
        Telegram.said.append(text)

    def ping(self, url: str | None) -> None:
        pass


class Keys:
    """The read keys in use (`ReadKeys.read_key`): none until the test holds one."""

    def __init__(self) -> None:
        self.held: dict[str, ApiKey] = {}

    def read_key(self, strategy: Strategy) -> ApiKey | None:
        return self.held.get(strategy.read_key or "")


class Child(FakeProcess):
    """One started child: what it was started with, and what stands for it in this process."""

    def __init__(self, module: str, cmd: Sequence[str], env: Mapping[str, str]) -> None:
        super().__init__()
        self.module, self.cmd, self.env = module, list(cmd), dict(env)
        self.warden: Any = None
        self.loop: Any = None
        self.code: int | None = None
        self.closing: list[Any] = []

    def terminate(self) -> None:
        for server in self.closing:
            server.close()
        super().terminate()

    kill = terminate


@dataclass
class World:
    base: Path
    db: MainDb = field(default_factory=MainDb)
    enables: Enables = field(default_factory=Enables)
    regs: Registrations = field(default_factory=Registrations)
    receipts: SignerReceipts = field(default_factory=SignerReceipts)
    used: Used = field(default_factory=Used)
    passkey: SoftPasskey = field(default_factory=SoftPasskey)
    library: KeyLibrary = field(default_factory=KeyLibrary)
    keys: Keys = field(default_factory=Keys)
    outcomes: Outcomes = field(default_factory=Outcomes)
    life_tables: MemoryLifecycleTables = field(default_factory=MemoryLifecycleTables)
    warden_tables: dict[str, MemoryWardenTables] = field(default_factory=dict)
    told: list[str] = field(default_factory=list)
    now: list[datetime] = field(default_factory=lambda: [NOW])
    secs: list[float] = field(default_factory=lambda: [0.0])
    started: list[Child] = field(default_factory=list)
    killed: list[int] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.boot()

    def boot(self) -> None:
        """A fresh supervisor over the same stored rows."""
        reads = SupervisorReads(self.db)
        self.book = book_of(self.db, self.regs, self.passkey, self.receipts, library=self.library)
        self.source_enables = SourceEnables(
            self.enables,
            self.enables,
            self.db,
            self.used,
            self.passkey.config,
            HOLD,
            lambda: self.now[0],
            self.told.append,
            reads,
            self.library.refusal,
            self.outcomes,
        )
        self.supervisor = Supervisor(self._spawn)
        uids = sandbox.UidPool()
        env = {
            "DATABASE_URL": "postgresql://main",
            "ITEM_STORE_URL": "postgresql://items",
            "ITEM_STORE_ENGINE_URL": "postgresql://items",
            "SUPERVISOR_MASTER_KEY": "not for a child",
        }
        groups: Any = Groups()
        keys: Any = self.keys
        hosted = HostedLauncher(
            self.supervisor,
            reads,
            None,  # type: ignore[arg-type]
            env,
            "postgresql://items",
            None,
            groups,
            base=self.base,
            read_keys=keys,
            uids=uids,
        )
        sources = SourceLauncher(
            self.supervisor, reads, env, None, groups, base=self.base, read_keys=keys, uids=uids
        )
        nothing: Any = SimpleNamespace(stop=lambda _: None)
        procs = StrategyProcesses(self.supervisor, hosted, nothing, lambda _: None, {}, {}, sources)
        self.life = Lifecycle(self.life_tables, procs, self, lambda: self.now[0], self.told.append)

    # The outside world.

    def beats(self) -> Mapping[str, datetime]:
        return {sid: t.beat_at for sid, t in self.warden_tables.items() if t.beat_at is not None}

    def tables(self, sid: str = SID) -> MemoryWardenTables:
        return self.warden_tables.setdefault(sid, MemoryWardenTables())

    def _spawn(self, cmd: Sequence[str], env: Mapping[str, str]) -> Child:
        module = cmd[cmd.index("-m") + 1]
        child = Child(module, cmd, env)
        if module == "arb.hosted.egress":
            path, hosts = cmd[cmd.index(module) + 1 : cmd.index(module) + 3]
            child.closing.append(Egress(allowed_hosts(hosts)).serve(path))
        elif module == "arb.hosted.source":
            sid = env["ARB_STRATEGY_ID"]
            child.warden = source_warden.from_env(sid, env)
            path = str(Path(env["HOSTED_DIR"]) / "sock" / "orders.sock")
            child.closing.append(source_warden.listen(path, source_warden.answerer(child.warden)))
        self.started.append(child)
        return child

    def spawn_code(self, own: Path, *_: object) -> Any:
        """In place of the kernel's confinement: the runner's loop over the code laid out in
        `own`, asking the warden on the code's own socket."""

        def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> Child:
            child = Child(cmd[cmd.index("-m") + 1], cmd, env)
            sys.modules.pop("funding", None)
            sys.path.insert(0, str(own / "code"))
            try:
                settings = json.loads((own / "settings.json").read_text())
                code = runner.load_source(env["HOSTED_ENTRY"], settings)
            finally:
                sys.path.remove(str(own / "code"))
            every = env.get("SOURCE_EVERY_SECS")
            asker = functools.partial(ask_socket, str(own / "sock" / "orders.sock"), timeout=5)
            child.loop = runner.loop(
                code, int(every) if every else None, asker, lambda: self.secs[0]
            )
            self.started.append(child)
            return child

        return spawn

    # What the console writes.

    def propose(self, m: dict[str, Any], bundle: dict[str, Any] | None = BUNDLE) -> str:
        if bundle is not None:
            self.db.insert_content("code_bundle", body_hash(bundle), bundle)
        self.db.create_agent_strategy(m["id"], "agent-a")
        self.db.insert_manifest(body_hash(m), m["id"], m, "agent-a")
        return body_hash(m)

    def body(self, m: dict[str, Any], action: str = "enable", **over: Any) -> dict[str, Any]:
        body: dict[str, Any] = {
            "version": 1,
            "type": "source_enable",
            "action": action,
            "strategy": m["id"],
            "manifest_hash": body_hash(m),
            "nonce": f"{len(self.enables.rows):032x}",
            "expires_at": (self.now[0] + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
        }
        if action == "enable":
            body["env"] = "demo"
        body.update(over)
        return body

    def sign(self, body: dict[str, Any], signer: SoftPasskey | None = None) -> str:
        rid = body_hash(body)
        self.enables.rows.append(
            SignedRow(len(self.enables.rows) + 1, rid, body, (signer or self.passkey).approve(rid))
        )
        return rid

    # The supervisor's loop, and one round of every child it started.

    def round(self, secs: float = 2.0) -> str:
        self.now[0] += timedelta(seconds=secs)
        self.secs[0] += secs
        self.source_enables.tick()
        runs = {**self.book.tick(), **self.source_enables.runs()}
        self.life.tick(self.db.rows(), runs, ())
        self.supervisor.tick()
        for child in self.live():
            if child.warden is not None:
                # A warden beats a moment after it was started, never in the same instant.
                child.warden.round(self.now[0] + timedelta(milliseconds=1))
        for child in self.live():
            if child.loop is not None:
                child.loop.tick()
        return self.state()

    def live(self) -> list[Child]:
        return [c for c in self.started if c.code is None]

    def child(self, module: str) -> Child:
        return next(c for c in reversed(self.started) if c.module == module)

    def state(self, sid: str = SID) -> str:
        r = self.life_tables.current.get(sid)
        return "draft" if r is None else r.state

    def enabled(self, m: dict[str, Any], **over: Any) -> str:
        """The source put live: proposed, enabled with a passkey, its hold over."""
        self.propose(m)
        rid = self.sign(self.body(m, **over))
        self.round()
        self.round(HOLD.total_seconds())
        return rid

    def take_told(self) -> list[str]:
        told, self.told[:] = list(self.told), []
        return told


@pytest.fixture
def w(monkeypatch: pytest.MonkeyPatch) -> Iterator[World]:
    with temporary_directory() as d:
        world = World(Path(d))
        Telegram.said = []
        monkeypatch.setattr(source_warden, "Outbox", Telegram)
        monkeypatch.setattr(source_warden, "PgWardenTables", lambda _dsn, sid: world.tables(sid))
        monkeypatch.setattr(sandbox, "hosted_spawn", world.spawn_code)
        # As root this would fork to kill what the code's uid left running.
        monkeypatch.setattr(sandbox, "kill_uid", world.killed.append)
        # Where the code's `sunshine.notify` and `account` find its warden.
        monkeypatch.setenv("HOSTED_SANDBOX", str(Path(d) / SID))
        yield world
        for child in world.live():
            child.terminate()
        sys.modules.pop("funding", None)


def test_a_source_runs_from_a_humans_signed_enable_once_its_hold_is_over(w: World) -> None:
    m = source_manifest()
    h = w.propose(m)
    assert w.round() == "draft"
    # Proposed only: nothing runs, and a source is given no item key.
    assert (w.started, w.db.by_id[SID].item_public_key) == ([], None)
    rid = w.sign(w.body(m))
    w.round()
    assert w.take_told() == [
        f"🛰️ 已收到启用数据源（模拟盘） {SID}\n请求 {rid[:12]}，10 秒后生效，之前可在控制台撤销"
    ]
    w.round(HOLD.total_seconds() - 3)
    assert (w.state(), w.started, w.db.by_id[SID].enabled) == ("draft", [], False)
    # The hold is over: the row is written, and the lifecycle starts it on that pass.
    assert w.round(3) == "starting"
    assert w.take_told() == [f"🛰️ 数据源 {SID} 已启用，开始读数据（模拟盘）\n请求 {rid[:12]}"]
    assert w.outcomes.rows == [(rid, SID, "applied", None)]
    s = w.db.by_id[SID]
    assert (s.enabled, s.approved_hash, s.approved_registration, s.env) == (True, h, rid, "demo")
    assert (s.item_public_key, s.read_key, s.subaccount_uid) == (None, None, None)
    # Its first heartbeat came with its warden: the next pass sees it running.
    assert w.round() == "running"
    assert [c.module for c in w.started] == [
        "arb.hosted.egress",
        "arb.hosted.source",
        "sunshine.source",
    ]
    report = w.tables().report
    assert report is not None and report["summary"] == "BTC 资金费率，第 1 次读取"


def test_a_sources_children_are_handed_the_proxy_and_nothing_of_the_order_path(w: World) -> None:
    w.enabled(source_manifest())
    w.round()
    egress, warden, code = (
        w.child("arb.hosted.egress"),
        w.child("arb.hosted.source"),
        w.child("sunshine.source"),
    )
    # OKX's hosts and the one its manifest declares, as for a strategy.
    assert egress.cmd[-1] == "www.okx.com,ws.okx.com,wspap.okx.com,api.example.com"
    own = str(w.base / SID)
    assert warden.env == {
        "DATABASE_URL": "postgresql://main",
        "HOME": "/nonexistent",
        "ARB_STRATEGY_ID": SID,
        "HOSTED_DIR": own,
        "OKX_ENV": "demo",
    }
    assert {k: v for k, v in code.env.items() if k not in ("PATH", "LANG", "HOME")} == {
        "PYTHONUNBUFFERED": "1",
        "ARB_STRATEGY_ID": SID,
        "HOSTED_ENTRY": "funding:Funding",
        "SOURCE_EVERY_SECS": "600",
        "ARB_ENV": "demo",
    } | ({"CONTRACTS_DIR": os.environ["CONTRACTS_DIR"]} if "CONTRACTS_DIR" in os.environ else {})
    # The same runner and warden a source always has: no node, no router.
    assert code.cmd[-3:] == ["-B", "-m", "sunshine.source"]
    assert warden.cmd[-3:] == ["-B", "-m", "arb.hosted.source"]


def test_a_running_source_reports_on_its_schedule_and_on_a_refresh_and_keeps_history(
    w: World,
) -> None:
    w.enabled(source_manifest())
    w.round()
    tables = w.tables()
    assert len(tables.history) == 1
    for _ in range(5):
        w.round(100)
    assert len(tables.history) == 1
    w.round(100)
    assert tables.report is not None and tables.report["summary"] == "BTC 资金费率，第 2 次读取"
    # A dashboard opened with a report older than `run.max_age_secs` asks for a new one.
    tables.asked_at = w.now[0]
    w.round()
    w.round()
    assert tables.report["summary"] == "BTC 资金费率，第 3 次读取"
    assert [r["metrics"][0]["value"] for r in tables.history.values()] == [1, 2, 3]
    assert w.state() == "running"


def test_a_running_source_answers_a_press_notifies_and_is_refused_an_order(w: World) -> None:
    w.enabled(source_manifest())
    w.round()
    tables = w.tables()
    assert tables.panel == {
        "defaults": [],
        "commands": [
            {"command": "alert", "description": "发一条提醒"},
            {"command": "order", "description": "试着下单"},
        ],
    }
    tables.presses += [Press("ab" * 32, "alert", None), Press("cd" * 32, "order", None)]
    w.round()
    assert tables.answers == {
        "ab" * 32: {"text": "已提醒"},
        "cd" * 32: {"text": "数据源不能下单：它只读数据，没有下单通道"},
    }
    assert Telegram.said == [f"<b>📝 数据源的消息 · {SID}</b>\nBTC 资金费率转负"]


def test_a_source_taken_off_by_a_signed_disable_stops_code_first_and_leaves_nothing(
    w: World,
) -> None:
    m = source_manifest()
    w.enabled(m)
    w.round()
    w.take_told()
    rid = w.sign(w.body(m, "disable"))
    w.round()
    assert w.take_told() == [
        f"🛰️ 已收到停用数据源 {SID}\n请求 {rid[:12]}，10 秒后生效，之前可在控制台撤销"
    ]
    assert w.state() == "running"
    stopped: list[str] = []
    for child in w.live():
        child.closing.append(SimpleNamespace(close=functools.partial(stopped.append, child.module)))
    assert w.round(HOLD.total_seconds()) == "off"
    assert w.take_told() == [f"🛰️ 数据源 {SID} 已停用，不再读数据\n请求 {rid[:12]}"]
    assert stopped == ["sunshine.source", "arb.hosted.source", "arb.hosted.egress"]
    assert (w.live(), (w.base / SID).exists()) == ([], False)
    # Whatever the code forked under its own uid dies with it.
    assert w.killed == [sandbox.HOSTED_UID_FIRST + 1]
    s = w.db.by_id[SID]
    # The version last approved stays named, for the console.
    assert (s.enabled, s.approved_hash) == (False, body_hash(m))
    assert [(x.from_state, x.to_state, x.event) for x in w.life_tables.moves[-2:]] == [
        ("running", "stopping", "withdrawn"),
        ("stopping", "off", "stopped"),
    ]
    w.round(60)
    assert (w.state(), w.live()) == ("off", [])


def test_a_source_whose_process_dies_is_restarted_by_its_lifecycle_with_backoff(w: World) -> None:
    w.enabled(source_manifest())
    w.round()
    w.take_told()
    before = len(w.started)
    w.child("sunshine.source").code = 1
    w.round()
    assert w.round() == "restarting"
    assert w.take_told() == [f"⚠️ <b>{SID}</b> 进程退出（{SID} 退出，退出码 1），5 秒后重启"]
    assert w.live() == []
    w.round()
    assert w.state() == "restarting"
    assert w.round(3) == "starting"
    assert w.round() == "running"
    assert [c.module for c in w.started[before:]] == [
        "arb.hosted.egress",
        "arb.hosted.source",
        "sunshine.source",
    ]
    # The new process reads at once: the code starts from nothing.
    report = w.tables().report
    assert report is not None and report["summary"] == "BTC 资金费率，第 1 次读取"
    assert len(w.tables().history) == 2


def test_a_running_source_keeps_running_across_a_supervisor_restart_without_a_new_request(
    w: World,
) -> None:
    w.enabled(source_manifest())
    w.round()
    w.take_told()
    for child in w.live():
        child.terminate()
    w.boot()
    # Its processes died with the supervisor; the stored enable starts them again, unasked.
    assert w.round() == "starting"
    assert w.round() == "running"
    assert w.take_told() == []
    assert len(w.outcomes.rows) == 1


def test_an_enable_undone_in_its_hold_changes_nothing(w: World) -> None:
    m = source_manifest()
    w.propose(m)
    rid = w.sign(w.body(m))
    w.round()
    w.take_told()
    w.enables.undos.add(rid)
    w.round()
    assert w.take_told() == [f"↩️ 启用数据源已撤销 {SID}\n请求 {rid[:12]}，没有生效"]
    w.round(60)
    assert (w.state(), w.started, w.db.by_id[SID].enabled) == ("draft", [], False)
    assert w.outcomes.rows == [(rid, SID, "undone", None)]


def _refused(w: World, body: dict[str, Any], signer: SoftPasskey | None = None) -> str:
    """What the human is told of a request the supervisor refuses when it first reads it."""
    w.sign(body, signer)
    w.round()
    (text,) = w.take_told()
    outcome, why = w.outcomes.rows[-1][2:]
    assert outcome == "refused" and why is not None
    action = "启用" if body.get("action") != "disable" else "停用"
    assert text == f"🛰️ {action}数据源被拒绝 {body['strategy']}\n{html.escape(why)}"
    return why


def test_an_enable_that_does_not_hold_is_refused_in_chinese_and_starts_nothing(w: World) -> None:
    m = source_manifest()
    h = w.propose(m)
    unknown = source_manifest(id="Nobody-001")
    assert _refused(w, w.body(unknown)) == "Nobody-001 不在列表里"
    assert (
        _refused(w, w.body(m, manifest_hash="ee" * 32))
        == "数据源描述 eeeeeeeeeeee 没有存档，或不是数据源的描述"
    )
    other = source_manifest(id="Other-001")
    w.propose(other)
    assert (
        _refused(w, w.body(m, manifest_hash=body_hash(other)))
        == f"数据源描述 {body_hash(other)[:12]} 写的是 Other-001，不是 {SID}"
    )
    assert _refused(w, w.body(m), SoftPasskey()) == "通行密钥验证不通过"
    assert _refused(w, w.body(m, read_key=READ_KEY, subaccount_uid=UID)) == (
        "这个数据源不用只读密钥，请求里却写了一把"
    )
    late = (w.now[0] + timedelta(minutes=16)).isoformat().replace("+00:00", "Z")
    assert _refused(w, w.body(m, expires_at=late)) == "有效期过长"
    assert _refused(w, w.body(m, env="paper")).startswith("请求格式不对（")
    assert _refused(w, w.body(m, "disable")) == f"{SID} 没有启用"
    # A newer version closes the older ones.
    newer = source_manifest(description="每五分钟读一次。")
    w.propose(newer)
    assert _refused(w, w.body(m)) == f"数据源描述 {h[:12]} 是 v1，已被 v2 取代：只能启用最新版本"
    w.round(60)
    assert (w.state(), w.started, w.db.by_id[SID].enabled) == ("draft", [], False)


def test_an_enable_whose_code_is_not_stored_is_refused(w: World) -> None:
    m = source_manifest()
    w.propose(m, bundle=None)
    assert _refused(w, w.body(m)) == f"代码 {body_hash(BUNDLE)[:12]} 没有存档"


def test_a_strategys_manifest_is_never_enabled_as_a_source_nor_a_sources_as_a_strategy(
    w: World,
) -> None:
    strategy = manifest(id="Agent-001")
    w.db.insert_content("code_bundle", strategy["code"]["hash"], BUNDLE)
    w.db.create_agent_strategy("Agent-001", "agent-a")
    w.db.insert_manifest(body_hash(strategy), "Agent-001", strategy, "agent-a")
    assert (
        _refused(w, w.body(strategy))
        == f"数据源描述 {body_hash(strategy)[:12]} 没有存档，或不是数据源的描述"
    )
    # A registration, the enable of a strategy, takes a strategy manifest only.
    m = source_manifest()
    w.propose(m)
    sw = StrategyWorld(w.db, w.regs, w.book, w.passkey, None, w.receipts, w.library)  # type: ignore[arg-type]
    sw.sign(sw.registration("enable", m, item_public_key="aa" * 32))
    w.round()
    assert (w.db.by_id[SID].enabled, w.state(), w.started) == (False, "draft", [])


def test_a_disable_must_name_the_version_that_runs_and_an_enable_keeps_its_environment(
    w: World,
) -> None:
    m = source_manifest()
    w.enabled(m)
    w.round()
    w.take_told()
    assert _refused(w, w.body(m, "disable", manifest_hash="ee" * 32)) == (
        "请求写的不是正在运行的版本"
    )
    assert _refused(w, w.body(m, env="live")) == (f"{SID} 正在模拟盘运行：先停用，再启用到实盘")
    assert w.round() == "running"


def test_a_row_changed_in_the_main_database_runs_nothing_no_human_signed(w: World) -> None:
    m = source_manifest()
    w.enabled(m)
    assert w.round() == "running"
    # Another version, stored and valid, written into the row with no enable naming it.
    newer = source_manifest(description="改过的代码。")
    w.propose(newer)
    signed = w.db.by_id[SID]
    w.db.by_id[SID] = dataclasses.replace(signed, approved_hash=body_hash(newer))
    assert w.round() == "off"
    assert w.live() == []
    # Nor another environment or key than the enable named.
    w.db.by_id[SID] = dataclasses.replace(signed, env="live")
    assert w.round() == "off"
    w.db.by_id[SID] = dataclasses.replace(signed, read_key=READ_KEY, subaccount_uid=UID)
    assert w.round() == "off"
    w.db.by_id[SID] = signed
    assert w.round() == "starting"


def test_a_source_that_asks_for_a_read_only_key_is_enabled_with_one_and_waits_for_it(
    w: World, at_okx: FakeOkx, monkeypatch: pytest.MonkeyPatch
) -> None:
    m = source_manifest(read_key=True)
    w.propose(m)
    assert _refused(w, w.body(m)) == "这个数据源要一把只读密钥，请求里没有写"
    rid = w.sign(w.body(m, read_key=READ_KEY, subaccount_uid=UID))
    w.round()
    # The venue is asked about the key only once the hold is over.
    assert w.library.asked == []
    w.round(HOLD.total_seconds())
    assert w.library.asked == [(SID, READ_KEY, UID, "demo")]
    s = w.db.by_id[SID]
    assert (s.enabled, s.read_key, s.subaccount_uid, s.approved_registration) == (
        True,
        READ_KEY,
        UID,
        rid,
    )
    # No key in use yet: nothing starts, as for a strategy.
    w.round()
    assert (w.state(), w.started) == ("starting", [])
    w.keys.held[READ_KEY] = ApiKey("demo-read", "s", "p")
    at_okx.envs = {"demo-read": "demo"}
    w.round()
    assert w.round() == "running"
    warden, code = w.child("arb.hosted.source"), w.child("sunshine.source")
    for env in (warden.env, code.env):
        assert env["OKX_API_KEY"] == "demo-read"
    # Its warden reads the account for it, with that key, in the environment of its enable.
    for name in ("OKX_API_KEY", "OKX_API_SECRET", "OKX_API_PASSPHRASE"):
        monkeypatch.setenv(name, warden.env[name])
    assert ask_socket(str(w.base / SID / "sock" / "orders.sock"), {"op": "account"}, 5) == {
        "currency": "BTC",
        "equity": "1.5",
        "positions": [],
    }
    assert at_okx.asked("demo-read") == {"demo"}


def test_a_read_key_the_library_refuses_is_said_in_chinese_and_a_silent_venue_is_asked_again(
    w: World,
) -> None:
    m = source_manifest(read_key=True)
    w.propose(m)
    for said, heard in (
        (f"read key {READ_KEY[:12]} is not in the library", "只读密钥 cdcdcdcdcdcd 不在密钥库里"),
        (f"read key {READ_KEY[:12]} serves Agent-002", "只读密钥 cdcdcdcdcdcd 正在给 Agent-002 用"),
        (f"read key {READ_KEY[:12]} does not open", "只读密钥 cdcdcdcdcdcd 解不开"),
        (
            f"read key {READ_KEY[:12]} refused: 密钥可以交易",
            "只读密钥 cdcdcdcdcdcd 被拒绝：密钥可以交易",
        ),
        (
            f"read key {READ_KEY[:12]} refused: OKX froze the key",
            "只读密钥 cdcdcdcdcdcd 被拒绝：OKX 冻结了这把密钥",
        ),
    ):
        w.library.refusals[READ_KEY] = said
        w.sign(w.body(m, read_key=READ_KEY, subaccount_uid=UID))
        w.round()
        w.take_told()
        w.round(HOLD.total_seconds())
        assert w.take_told() == [f"🛰️ 启用数据源被拒绝 {SID}\n{heard}"]
        assert w.db.by_id[SID].enabled is False
    # The venue does not answer: nothing is decided, and it is asked again each round.
    w.library.refusals[READ_KEY] = f"read key {READ_KEY[:12]} refused: OKX 没有应答密钥检查"
    rid = w.sign(w.body(m, read_key=READ_KEY, subaccount_uid=UID))
    w.round()
    w.take_told()
    w.round(HOLD.total_seconds())
    assert w.take_told() == [
        f"⚠️ 数据源启停未能执行 · {SID}\nOKX 没有应答密钥检查\n每轮重试，直到请求过期"
    ]
    w.round()
    assert (w.take_told(), w.db.by_id[SID].enabled) == ([], False)
    del w.library.refusals[READ_KEY]
    w.round()
    assert w.take_told() == [f"🛰️ 数据源 {SID} 已启用，开始读数据（模拟盘）\n请求 {rid[:12]}"]
    assert w.db.by_id[SID].enabled is True


def test_a_source_reads_the_subaccount_a_strategy_trades_and_two_strategies_still_cannot_share(
    w: World,
) -> None:
    # A source reads subaccount UID with a key of its own.
    w.enabled(source_manifest(read_key=True), read_key=READ_KEY, subaccount_uid=UID)
    assert w.db.by_id[SID].subaccount_uid == UID
    # A strategy is enabled to trade the subaccount the source reads.
    sw = StrategyWorld(w.db, w.regs, w.book, w.passkey, None, w.receipts, w.library)  # type: ignore[arg-type]
    trader = manifest(id="Agent-001")
    sw.propose(trader)
    sw.sign(
        sw.registration(
            "enable", trader, subaccount_uid=UID, keys={"trade": "11" * 32, "read": "12" * 32}
        )
    )
    w.round()
    assert w.db.by_id["Agent-001"].enabled is True
    # And a second source may read the subaccount that strategy now trades.
    basis = source_manifest(id="Basis-001", read_key=True)
    w.enabled(basis, read_key="13" * 32, subaccount_uid=UID)
    assert w.db.by_id["Basis-001"].enabled is True
    # Code that trades still holds its subaccount alone.
    second = manifest(id="Agent-002")
    sw.propose(second)
    sw.sign(
        sw.registration(
            "enable", second, subaccount_uid=UID, keys={"trade": "21" * 32, "read": "22" * 32}
        )
    )
    w.round()
    assert w.db.by_id["Agent-002"].enabled is False
    # Each key was asked about for the code it serves, a source's as a strategy's.
    assert w.library.asked == [
        (SID, READ_KEY, UID, "demo"),
        ("Agent-001", "12" * 32, UID, "demo"),
        ("Basis-001", "13" * 32, UID, "demo"),
    ]
