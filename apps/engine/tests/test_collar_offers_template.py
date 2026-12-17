"""The collar list's template: a data source that reads only when its report is asked for and
returns the collars on offer right now as its report.

Only the outside world is stood in for: the venue's and the mood index's HTTP answers (the
collar advisor's `Venue`), the clock, and the source's warden on `orders.sock`.
"""

from __future__ import annotations

import json
import sys
import time
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import pytest

import sunshine
from arb.hosted.fake_okx import FakeOkx
from arb.items.contracts import panel_problems, report_problems
from arb.store.warden_tables import MemoryWardenTables
from sunshine import source as runner
from tests.hosted_node import SourceProcess, SourceWarden, temporary_directory
from tests.test_collar_template import DUE, HISTORY_URL, Venue, many

SOURCE = Path(__file__).resolve().parents[1] / "templates" / "collar_offers"
TEMPLATE = json.loads(
    (
        Path(__file__).resolve().parents[3] / "contracts" / "templates" / "collar_offers.json"
    ).read_text()
)
# The bundle's modules import each other by their file names, as in its sandbox.
sys.path.append(str(SOURCE))

import offers_source  # noqa: E402

import offers_market  # noqa: E402

SHIPPED: dict[str, Any] = json.loads((SOURCE / "settings.json").read_text())
COLLAR = Path(__file__).resolve().parents[1] / "templates" / "collar"


def test_the_template_the_console_offers_is_the_code_kept_here() -> None:
    files = sorted([*SOURCE.glob("*.py"), SOURCE / "settings.json"])
    assert TEMPLATE["files"] == {f.name: f.read_text() for f in files}, (
        "run scripts/make_templates.py after changing the template's files"
    )
    assert TEMPLATE["hosts"] == [httpx.URL(offers_market.MOOD_URL).host]


def test_the_template_is_a_source_read_only_when_its_report_is_asked_for() -> None:
    cls = runner.entry_class(TEMPLATE["entry"])
    assert cls.INTERFACE_VERSION == sunshine.INTERFACE_VERSION
    assert TEMPLATE["type"] == "source" and TEMPLATE["run"] == {"max_age_secs": 300}
    assert "read_key" not in TEMPLATE


def test_it_lists_by_the_collar_advisors_rule_and_settings() -> None:
    # A bundle imports no other bundle: the rule is a copy, and it must stay the same rule.
    theirs = (COLLAR / "collar_rule.py").read_text()
    assert (SOURCE / "offers_rule.py").read_text() == theirs
    advisor = json.loads((COLLAR / "settings.json").read_text())
    assert {name: advisor[name] for name in SHIPPED} == SHIPPED


@dataclass
class Rig:
    venue: Venue
    tables: MemoryWardenTables
    said: list[str]
    warden: SourceWarden
    now: datetime = DUE

    def start(self, settings: dict[str, Any] | None = None) -> Any:
        return runner.load_source(TEMPLATE["entry"], settings or SHIPPED)

    def read(self, source: Any) -> dict[str, Any]:
        report: dict[str, Any] = source.read()
        assert report_problems(report) == []
        return report


@pytest.fixture
def rig(monkeypatch: pytest.MonkeyPatch) -> Iterator[Rig]:
    with temporary_directory() as d:
        tables, said = MemoryWardenTables(), []
        r = Rig(
            Venue(lambda: r.now), tables, said, SourceWarden(Path(d), "Offers-001", tables, said)
        )
        monkeypatch.setenv("HOSTED_SANDBOX", d)
        monkeypatch.setenv("ARB_ENV", "live")
        monkeypatch.setattr(offers_market, "LONG_HISTORY_PAUSE_SECS", 0.0)
        monkeypatch.setattr(offers_source.CollarOffers, "wall_clock", staticmethod(lambda: r.now))
        # Every client the bundle makes reaches the stand-in venue and nothing else.
        client = partial(httpx.Client, transport=r.venue.transport, trust_env=False)
        monkeypatch.setattr(httpx, "Client", client)
        yield r
        r.warden.close()
        # It only reads: no notice, nothing kept, nothing asked of the order path.
        assert said == [] and tables.state == {} and r.warden.order_asks == []


def texts(report: dict[str, Any]) -> str:
    return "\n".join(d["text"] for d in report.get("details", []))


def figures(report: dict[str, Any]) -> dict[str, float]:
    return {m["name"]: m["value"] for m in report.get("metrics", [])}


def test_a_read_lists_the_collars_on_offer_whatever_the_signal_says(rig: Rig) -> None:
    rig.venue.level = 80.0
    report = rig.read(rig.start())
    assert (
        report["summary"]
        == "⚪ 信号未触发，以下仅供参考。此刻有 1 个不花钱的领口。只提示，不下单。"
    )
    assert report["state"] == "未触发"
    assert figures(report) == {
        "BTC 现价": 100.0,
        "4 年高点": 100.0,
        "距 4 年高点": 0.0,
        "近 30 天涨幅": 0.25,
        "不花钱的领口": 1,
        "贪婪指数（极度贪婪）": 81,
    }
    listed = texts(report)
    assert "信号的条件：离最高点 3% 以内，且近 30 天涨幅不到 10%。" in listed
    # 0.01 BTC a contract at the venue: a hundred contracts a coin.
    assert "两边各 100 张" in listed
    # The expiry as a time the console writes in the reader's zone.
    assert "📅 {at: 2027-02-26T08:00:00Z} 到期（剩 81 天）" in listed
    assert "保底 90（-10%）　封顶 115（+15%）　净收 0 U" in listed
    assert "买 BTC-USD-270226-90-P @ 0.02\n" in listed
    assert "卖 BTC-USD-270226-115-C @ 0.021　净收 0.001 BTC" in listed
    assert "2 次是大顶，5 次不是" in listed and "只提示，不下单" in listed
    assert "next_at" not in report


def test_on_a_day_of_a_signal_the_list_says_so(rig: Rig) -> None:
    report = rig.read(rig.start())
    assert report["summary"] == "🟢 信号已触发。此刻有 1 个不花钱的领口。只提示，不下单。"
    assert report["state"] == "已触发"


def test_when_no_call_pays_for_a_put_it_says_there_is_none(rig: Rig) -> None:
    rig.venue.book = {"BTC-USD-270226-90-P": ("0.019", "0.020")}
    report = rig.read(rig.start())
    assert "此刻没有不花钱的领口。" in report["summary"]
    assert figures(report)["不花钱的领口"] == 0
    assert "此刻没有不花钱的领口：卖 call 收的钱不够付 put。" in texts(report)


def test_without_data_the_report_says_so_and_the_next_read_lists_again(rig: Rig) -> None:
    source = rig.start()
    rig.venue.down = True
    assert rig.read(source) == {
        "version": 1,
        "summary": "⚠️ 领口方案没算出来：行情数据暂时取不到，请稍后再刷新。只提示，不下单。",
        "state": "没取到",
    }
    rig.venue.down = False
    assert "保底 90" in texts(rig.read(source))


def test_a_missing_mood_index_does_not_stop_the_list(rig: Rig) -> None:
    rig.venue.mood_down = True
    report = rig.read(rig.start())
    assert "贪婪指数 —（没取到）。" in texts(report) and "保底 90" in texts(report)
    assert not [name for name in figures(report) if name.startswith("贪婪指数")]


def test_a_read_reuses_the_days_history_and_then_fetches_only_the_days_since(rig: Rig) -> None:
    source = rig.start()
    rig.read(source)
    # 900 days in pages of a hundred, and one more that comes back empty.
    assert rig.venue.asked(HISTORY_URL) == 10
    rig.read(source)
    assert rig.venue.asked(HISTORY_URL) == 10
    rig.now = DUE + timedelta(days=1)
    rig.read(source)
    assert rig.venue.asked(HISTORY_URL) == 11


def test_a_long_list_stays_within_what_a_report_may_hold(rig: Rig) -> None:
    rig.venue.book = many(expiries=4)
    report = rig.read(rig.start())
    whole = texts(report)
    # Every collar with its contracts, and the closing words once.
    assert whole.count("保底 ") == whole.count("买 BTC-USD-") == whole.count("卖 BTC-USD-") == 20
    assert whole.count("只提示，不下单") == 1
    rig.venue.book = many(expiries=11)
    report = rig.read(rig.start())
    whole = texts(report)
    # Too long with the contracts: every collar is still listed, without them.
    assert whole.count("保底 ") == 55 and "买 BTC-USD-" not in whole


def test_a_setting_the_list_does_not_read_keeps_it_from_starting(rig: Rig) -> None:
    with pytest.raises(ValueError, match="unknown settings for the collar list: check_time_utc"):
        rig.start({**SHIPPED, "check_time_utc": "09:00"})
    with pytest.raises(ValueError, match="missing settings for the collar list: floors"):
        rig.start({k: v for k, v in SHIPPED.items() if k != "floors"})


def test_its_runner_reads_at_the_start_and_then_only_when_its_report_is_asked_for(rig: Rig) -> None:
    secs = [0.0]
    loop = runner.loop(rig.start(), TEMPLATE["run"].get("every_secs"), clock=lambda: secs[0])
    loop.tick()
    assert rig.tables.report is not None and rig.tables.report["state"] == "已触发"
    assert rig.tables.panel is not None and panel_problems(rig.tables.panel) == []
    assert rig.tables.panel == {"defaults": [], "commands": []}
    asked = len(rig.venue.requests)
    secs[0] += 86400
    loop.tick()
    assert len(rig.venue.requests) == asked
    # What the console writes when the dashboard is opened with a report older than
    # `run.max_age_secs`, or a human presses 刷新.
    rig.venue.book = {"BTC-USD-270226-90-P": ("0.019", "0.020")}
    rig.tables.asked_at = datetime.now(UTC)
    loop.tick()
    assert (
        len(rig.venue.requests) > asked and "此刻没有不花钱的领口。" in rig.tables.report["summary"]
    )


def test_the_bundle_runs_under_the_light_runner_and_reports_what_it_could_not_read() -> None:
    # The stand-in venue keeps forty days of index candles: too few to call anything a high.
    okx = FakeOkx([])
    tables, said = MemoryWardenTables(), []
    with temporary_directory() as d:
        directory = Path(d)
        warden = SourceWarden(directory, "Offers-001", tables, said)
        process = SourceProcess(directory, TEMPLATE["files"], TEMPLATE["entry"], SHIPPED, okx)
        try:
            deadline = time.monotonic() + 90
            while tables.report is None and time.monotonic() < deadline:
                time.sleep(0.2)
            assert tables.report is not None, process.tail(60)
            assert tables.report["state"] == "没取到"
            assert "Traceback" not in process.tail(400), process.tail(60)
        finally:
            process.close()
            warden.close()
    okx.close()
    assert warden.order_asks == [] and said == []
