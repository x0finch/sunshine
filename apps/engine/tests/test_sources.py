"""A data source: hosted code that only reads and reports, and never places an order.

Driven as production drives it: the source's code asks its warden over its own socket
(`arb.hosted.source`), from the light runner's loop (`sunshine.source`). The fakes are the main
database's rows, Telegram and the clock.
"""

from __future__ import annotations

import functools
import logging
import subprocess
import sys
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

import sunshine
from arb.hosted import source as source_warden
from arb.store.warden_tables import MemoryWardenTables, Press
from sunshine import source as runner
from sunshine.commands import Button, Command, Commands, Reply, utc
from sunshine.wire import ask as ask_socket
from tests.hosted_node import temporary_directory

NOW = datetime(2026, 12, 17, 9, tzinfo=UTC)
ID = "Rates-001"


class Rates:
    """A source with one command of its own, as an agent would write it."""

    def __init__(self, settings: dict[str, Any]) -> None:
        self.asset = settings.get("asset", "BTC")
        self.rate = "0.01"
        self.reads = 0
        self.fail = False

    def read(self) -> dict[str, Any]:
        self.reads += 1
        if self.fail:
            raise ConnectionError("the rates API did not answer")
        return {
            "version": 1,
            "summary": f"{self.asset} 资金费率 {self.rate}",
            "state": "正常",
            "metrics": [{"name": "资金费率", "value": float(self.rate), "kind": "percent"}],
            "next_at": utc(NOW + timedelta(minutes=10)),
        }

    def commands(self) -> list[Command]:
        buttons = [[Button(x, x) for x in ("BTC", "ETH")]]
        return [Command("asset", "看哪个币", buttons, self.asset)]

    def on_command(self, command: str, data: str | None) -> Reply:
        assert data is not None
        self.asset = data
        return Reply(f"已改看 {data}")


class Pings:
    def __init__(self) -> None:
        self.urls: list[str | None] = []

    def ping(self, url: str | None) -> None:
        self.urls.append(url)


@dataclass
class Running:
    """A source's warden on its socket, and the runner's loop asking it."""

    tables: MemoryWardenTables
    said: list[str]
    code: Rates
    loop: Commands
    path: str
    # The warden's clock, which stamps each report, and the runner's own.
    at: list[datetime]
    secs: list[float] = field(default_factory=lambda: [0.0])

    def pass_secs(self, secs: float) -> None:
        self.secs[0] += secs
        self.at[0] += timedelta(seconds=secs)

    def ask(self, message: dict[str, Any]) -> Any:
        return ask_socket(self.path, message, 5)


def _running(
    d: str, every_secs: int | None, account: Any = None, tables: MemoryWardenTables | None = None
) -> tuple[Running, Any]:
    tables = tables or MemoryWardenTables()
    said: list[str] = []
    at = [NOW]
    path = str(Path(d) / "sock" / "orders.sock")
    Path(path).parent.mkdir(exist_ok=True)
    common = source_warden.services(ID, tables, said.append, Pings(), None, account, lambda: at[0])
    server = source_warden.listen(path, source_warden.answerer(common))
    code = Rates({"asset": "BTC"})
    r = Running(tables, said, code, None, path, at)  # type: ignore[arg-type]
    r.loop = runner.loop(
        code, every_secs, functools.partial(ask_socket, path, timeout=5), lambda: r.secs[0]
    )
    return r, server


@pytest.fixture
def scheduled(monkeypatch: pytest.MonkeyPatch) -> Iterator[Running]:
    """A source that reads every ten minutes."""
    with temporary_directory() as d:
        # Where `sunshine.recall`, `notify` and `account` find the warden.
        monkeypatch.setenv("HOSTED_SANDBOX", d)
        r, server = _running(d, 600)
        yield r
        server.close()


@pytest.fixture
def on_request() -> Iterator[Running]:
    """A source that reads only when its report is asked for (`run.max_age_secs` alone)."""
    with temporary_directory() as d:
        r, server = _running(d, None)
        yield r
        server.close()


def test_the_runner_and_what_a_source_imports_load_without_the_framework(tmp_path: Path) -> None:
    (tmp_path / "rates.py").write_text(
        "import sunshine\n"
        "from sunshine.commands import Button, Command, Reply, utc\n\n\n"
        "class Rates:\n"
        "    INTERFACE_VERSION = 3\n\n"
        "    def __init__(self, settings):\n"
        "        self.settings = settings\n\n"
        "    def read(self):\n"
        "        return {'version': 1, 'summary': self.settings['asset']}\n"
    )
    program = (
        "import sys\n"
        # An import of the framework, by anything the runner loads, fails from here on.
        "sys.modules['nautilus_trader'] = None\n"
        f"sys.path.append({str(tmp_path)!r})\n"
        "from sunshine import source\n"
        "built = source.load_source('rates:Rates', {'asset': 'BTC'})\n"
        "print(built.read()['summary'], source.loop(built, 60).panel())\n"
        "loaded = sorted(m for m in sys.modules if m.split('.')[0] in ('nautilus_trader', 'arb'))\n"
        "print(loaded)\n"
    )
    done = subprocess.run([sys.executable, "-c", program], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    assert done.stdout.splitlines() == [
        "BTC {'defaults': [], 'commands': []}",
        # Only the entry this test planted; `sunshine` never imports the service either.
        "['nautilus_trader']",
    ]


def test_a_source_reports_at_start_and_then_on_its_schedule(scheduled: Running) -> None:
    r = scheduled
    r.loop.tick()
    assert r.tables.report is not None and r.tables.report["summary"] == "BTC 资金费率 0.01"
    assert r.tables.made_at == NOW
    r.pass_secs(599)
    r.loop.tick()
    assert (r.code.reads, r.tables.made_at) == (1, NOW)
    r.pass_secs(1)
    r.code.rate = "0.02"
    r.loop.tick()
    r.loop.tick()
    assert r.code.reads == 2
    assert r.tables.report["summary"] == "BTC 资金费率 0.02"
    assert r.tables.made_at == NOW + timedelta(seconds=600)


def test_a_source_reads_at_once_when_a_refresh_is_asked(scheduled: Running) -> None:
    r = scheduled
    r.loop.tick()
    r.pass_secs(30)
    # What the console writes when a human presses 刷新, or opens a dashboard whose report is
    # older than the source's `run.max_age_secs`.
    r.tables.asked_at = r.at[0]
    r.loop.tick()
    r.loop.tick()
    assert (r.code.reads, r.tables.made_at) == (2, NOW + timedelta(seconds=30))


def test_a_source_with_no_schedule_reads_only_when_asked(on_request: Running) -> None:
    r = on_request
    r.loop.tick()
    r.pass_secs(86400)
    r.loop.tick()
    assert (r.code.reads, r.tables.made_at) == (1, NOW)
    r.tables.asked_at = r.at[0]
    r.loop.tick()
    assert (r.code.reads, r.tables.made_at) == (2, NOW + timedelta(days=1))


def test_every_report_of_a_source_is_kept_as_history(scheduled: Running) -> None:
    r = scheduled
    r.loop.tick()
    r.pass_secs(600)
    r.code.rate = "0.03"
    r.loop.tick()
    assert {at: h["metrics"][0]["value"] for at, h in r.tables.history.items()} == {
        NOW: 0.01,
        NOW + timedelta(seconds=600): 0.03,
    }


def test_a_read_that_raises_is_logged_and_the_last_good_report_stays_while_it_runs_on(
    scheduled: Running, caplog: pytest.LogCaptureFixture
) -> None:
    r = scheduled
    rounds: list[float] = []

    def sleep(secs: float) -> None:
        rounds.append(secs)
        if len(rounds) == 1:
            r.code.fail = True
        r.pass_secs(600)
        if len(rounds) == 3:
            r.code.fail = False
        if len(rounds) == 4:
            raise KeyboardInterrupt

    with caplog.at_level(logging.ERROR), pytest.raises(KeyboardInterrupt):
        runner.run(r.loop, sleep)
    assert "read: the callback failed" in caplog.text
    # Four rounds: a good read, two that raised, a good one again.
    assert r.code.reads == 4
    assert sorted(r.tables.history) == [NOW, NOW + timedelta(seconds=1800)]
    assert r.tables.made_at == NOW + timedelta(seconds=1800)


def test_a_sources_commands_work_as_a_strategys_and_it_has_no_pause_resume_or_close(
    scheduled: Running,
) -> None:
    r = scheduled
    r.loop.tick()
    assert r.tables.panel == {
        "defaults": [],
        "commands": [
            {
                "command": "asset",
                "description": "看哪个币",
                "inline_keyboard": [
                    [
                        {"text": "BTC", "callback_data": "BTC"},
                        {"text": "ETH", "callback_data": "ETH"},
                    ]
                ],
                "current": "BTC",
            }
        ],
    }
    r.tables.presses += [Press("ab" * 32, "asset", "ETH"), Press("cd" * 32, "pause", None)]
    r.pass_secs(5)
    r.loop.tick()
    assert r.tables.answers == {
        "ab" * 32: {"text": "已改看 ETH"},
        "cd" * 32: {"text": "这个数据源没有命令 pause"},
    }
    # A press is followed by a new report, and the panel shows the button now in force.
    assert r.tables.report is not None and r.tables.report["summary"] == "ETH 资金费率 0.01"
    assert r.tables.panel["commands"][0]["current"] == "ETH"


def test_a_press_a_source_took_and_never_answered_is_ended_in_its_own_words() -> None:
    tables = MemoryWardenTables()
    tables.taken.append("ab" * 32)
    tables.presses.append(Press("cd" * 32, "asset", "ETH"))
    tables.pressed_at["cd" * 32] = NOW - timedelta(minutes=11)
    with temporary_directory() as d:
        _, server = _running(d, 600, tables=tables)
        server.close()
    assert tables.answers == {
        "ab" * 32: {"text": "数据源在回应这次按键前重启，结果未知；请先看它的报告，需要时再按一次"},
        "cd" * 32: {"text": "按下时数据源未在运行，这次按键未执行；需要时请再按一次"},
    }


def test_a_source_remembers_and_notifies_as_a_strategy_does_marked_as_a_sources(
    scheduled: Running,
) -> None:
    r = scheduled
    sunshine.remember("last", "0.01")
    assert sunshine.recall("last") == "0.01" and r.tables.state == {"last": "0.01"}
    assert sunshine.notify("资金费率转负 <注意>") is True
    assert r.said == ["<b>📝 数据源的消息 · Rates-001</b>\n资金费率转负 &lt;注意&gt;"]


def test_an_order_sent_to_a_sources_warden_is_refused_in_chinese(scheduled: Running) -> None:
    r = scheduled
    order = {
        "version": 2,
        "type": "order_request",
        "strategy": ID,
        "request_id": "open-0001",
        "action": {
            "kind": "open",
            "order": {
                "instrument": "BTC-USD-SWAP",
                "side": "buy",
                "size": "1",
                "price": "90000",
            },
        },
    }
    refusal = {"status": "refused", "detail": "数据源不能下单：它只读数据，没有下单通道"}
    assert r.ask({"op": "order", "request": order}) == refusal
    for op in ("status", "recent", "book", "opens", "close_all"):
        assert r.ask({"op": op}) == refusal
    with pytest.raises(RuntimeError, match="平台应答里的订单不是列表"):
        sunshine.items()
    assert r.ask({"op": "transfer"}) == {
        "status": "refused",
        "detail": "数据源的平台接口没有这个请求",
    }


def test_a_source_without_a_key_is_told_it_cannot_read_the_account(scheduled: Running) -> None:
    with pytest.raises(sunshine.VenueUnread, match="这个数据源启用时没有只读密钥"):
        sunshine.account()


def test_a_source_with_a_read_only_key_reads_the_account_through_its_warden(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def account(currency: str | None = None) -> dict[str, Any]:
        return {"currency": currency or "BTC", "equity": "1.5", "positions": []}

    with temporary_directory() as d:
        monkeypatch.setenv("HOSTED_SANDBOX", d)
        _, server = _running(d, 600, account)
        try:
            assert sunshine.account() == {"currency": "BTC", "equity": "1.5", "positions": []}
            assert sunshine.account("USDT")["currency"] == "USDT"
        finally:
            server.close()


def test_a_sources_warden_beats_for_its_lifecycle() -> None:
    tables, pings = MemoryWardenTables(), Pings()
    common = source_warden.services(ID, tables, lambda _: None, pings, "https://alive", None)
    common.round(NOW)
    common.round(NOW + timedelta(seconds=59))
    assert tables.beat_at == NOW
    common.round(NOW + timedelta(seconds=60))
    assert tables.beat_at == NOW + timedelta(seconds=60)
    assert pings.urls == ["https://alive"]


def test_a_source_written_for_a_newer_interface_or_without_read_does_not_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "newer_source.py").write_text(
        "class Newer:\n"
        "    INTERFACE_VERSION = 4\n\n"
        "    def __init__(self, settings):\n        pass\n\n"
        "    def read(self):\n        return {}\n\n\n"
        "class Mute:\n"
        "    def __init__(self, settings):\n        pass\n"
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    assert sunshine.INTERFACE_VERSION == 3
    with pytest.raises(SystemExit, match="written for platform interface 4; this one is 3"):
        runner.load_source("newer_source:Newer", {})
    with pytest.raises(SystemExit, match="is not a data source: it has no read"):
        runner.load_source("newer_source:Mute", {})
