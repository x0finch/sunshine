"""The trend option advisor's template: the bundle the console offers, its rule, and what a
human sees of it.

Only the outside world is stood in for: the two venues' public HTTP (OKX and Deribit, one
`httpx.MockTransport`), the wall clock, and the strategy's warden on `orders.sock`, which keeps
its memory, notices and report as a warden does (`Facilities`, `Commands`) and records any
order it is handed. The last test starts the bundle in the real runner's node.
"""

from __future__ import annotations

import json
import sys
import time as wall
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest

import sunshine
from arb.hosted.commands import Commands
from arb.hosted.desk import Outcome
from arb.hosted.facilities import NOTICES_PER_HOUR, Facilities
from arb.hosted.fake_okx import FakeOkx
from arb.hosted.warden import serve
from arb.items.contracts import report_problems
from arb.store.warden_tables import MemoryWardenTables
from tests.fakes import D
from tests.hosted_node import HostedNode, temporary_directory

SOURCE = Path(__file__).resolve().parents[1] / "templates" / "trend_options"
TEMPLATE_FILE = Path(__file__).resolve().parents[3] / "contracts/templates/trend_options.json"
TEMPLATE = json.loads(TEMPLATE_FILE.read_text())
BUNDLE: dict[str, str] = TEMPLATE["files"]
SETTINGS: dict[str, Any] = json.loads((SOURCE / "settings.json").read_text())
# The bundle's modules import each other by their file names, as in a hosted node.
sys.path.append(str(SOURCE))

import trend_strategy  # noqa: E402

import trend_advisor  # noqa: E402
import trend_market  # noqa: E402
import trend_rule as rule  # noqa: E402

TODAY = date(2026, 12, 3)
DUE = datetime(2026, 12, 3, 9, 5, tzinfo=UTC)
EXPIRY = datetime(2026, 12, 18, 8, tzinfo=UTC)
HOUR_MS = 3_600_000
# How the warden marks a notice as the code's own words.
MARK = "<b>📝 策略代码的消息 · Agent-001</b>\n"


def test_the_template_the_console_offers_is_the_code_kept_here() -> None:
    files = sorted([*SOURCE.glob("*.py"), SOURCE / "settings.json"])
    assert {f.name: f.read_text() for f in files} == BUNDLE, (
        "run scripts/make_templates.py after changing the template's files"
    )
    module, _class = TEMPLATE["entry"].split(":")
    assert f"{module}.py" in BUNDLE
    # Deribit's volatility index is read from a host the platform does not allow by itself.
    assert TEMPLATE["hosts"] == [httpx.URL(trend_market.DERIBIT_URL).host]


# -- the rule ----------------------------------------------------------------------------

PARAMS = rule.TrendParams(
    fast_days=6, slow_days=60, history_days=250, rank_window_days=365, max_rank=0.38,
    min_days=8, max_days=21, target_days=14, target_delta=D("0.40"), budget=D("0.05"),
)  # fmt: skip


def prices(path: list[float]) -> list[rule.DailyPrice]:
    first = TODAY - timedelta(days=len(path) - 1)
    return [rule.DailyPrice(first + timedelta(days=i), D(str(p))) for i, p in enumerate(path)]


def vols(today: float, past: float = 0.6, days: int = 365) -> dict[date, float]:
    out = {TODAY - timedelta(days=i): past + i * 1e-6 for i in range(1, days + 1)}
    out[TODAY] = today
    return out


def test_ema_weights_recent_values_more() -> None:
    assert rule.ema([1.0, 1.0, 1.0], 6) == [1.0, 1.0, 1.0]
    rising = rule.ema([float(i) for i in range(100)], 6)
    assert 99 - rising[-1] == pytest.approx(2.5, abs=0.01)
    assert rule.ema([float(i) for i in range(100)], 60)[-1] < rising[-1]


def test_volatility_rank_is_the_share_of_cheaper_days() -> None:
    assert rule.volatility_rank([0.4, 0.5, 0.6, 0.7], 0.55) == 0.5
    assert rule.volatility_rank([0.4, 0.5], 0.3) == 0.0


def test_a_steady_trend_is_quiet() -> None:
    signal = rule.evaluate(prices([100 + i for i in range(250)]), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is rule.Verdict.QUIET and signal.kind is None
    assert signal.fast > signal.slow and signal.rank == 0.0


def cross_up() -> list[float]:
    # A long decline, then a jump on the last day large enough to lift the fast average.
    path = [400.0 - i for i in range(249)]
    return [*path, path[-1] * 2.0]


def test_a_cross_up_with_cheap_options_says_buy_a_call() -> None:
    signal = rule.evaluate(prices(cross_up()), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is rule.Verdict.BUY and signal.kind is rule.OptionKind.CALL
    assert signal.day == TODAY and signal.volatility == 0.3


def test_a_cross_with_dear_options_is_reported_but_not_bought() -> None:
    signal = rule.evaluate(prices(cross_up()), vols(0.9), TODAY, PARAMS)
    assert signal.verdict is rule.Verdict.TOO_DEAR and signal.kind is rule.OptionKind.CALL
    assert signal.rank == 1.0


def test_a_cross_down_says_buy_a_put() -> None:
    path = [100.0 + i for i in range(249)]
    signal = rule.evaluate(prices([*path, path[-1] * 0.5]), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is rule.Verdict.BUY and signal.kind is rule.OptionKind.PUT


def test_yesterdays_cross_is_not_todays() -> None:
    path = cross_up()
    signal = rule.evaluate(prices([*path[1:], path[-1]]), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is rule.Verdict.QUIET


def test_gaps_in_either_history_give_no_verdict() -> None:
    history = prices(cross_up())
    with pytest.raises(rule.IncompleteHistory, match="指数日线 250 天里缺 1 天"):
        rule.evaluate(history[:100] + history[101:], vols(0.3), TODAY, PARAMS)
    with pytest.raises(rule.IncompleteHistory, match="波动率历史 365 天里只有 200 天"):
        rule.evaluate(history, vols(0.3, days=200), TODAY, PARAMS)
    no_today = {d: v for d, v in vols(0.3).items() if d != TODAY}
    with pytest.raises(rule.IncompleteHistory, match="今天的也没有"):
        rule.evaluate(history, no_today, TODAY, PARAMS)


def contract(days: int, strike: int, kind: rule.OptionKind) -> rule.OptionContract:
    expiry = datetime.combine(TODAY + timedelta(days=days), datetime.min.time(), UTC).replace(
        hour=8
    )
    return rule.OptionContract(
        f"BTC-USD-{expiry:%y%m%d}-{strike}-{kind.value}", kind, D(strike), expiry,
        D("0.01"), D(1), D(1), D("0.0001"),
    )  # fmt: skip


def quote(
    days: int, strike: int, kind: rule.OptionKind, delta: str | None, ask: str | None = "0.02"
) -> rule.OptionQuote:
    return rule.OptionQuote(
        contract(days, strike, kind), D("0.019"), D(ask) if ask else None,
        D(delta) if delta else None, D("0.0195"),
    )  # fmt: skip


def test_choose_takes_the_nearest_expiry_then_the_nearest_delta() -> None:
    call, put = rule.OptionKind.CALL, rule.OptionKind.PUT
    quotes = [
        quote(7, 60000, call, "0.40"),  # too soon
        quote(15, 58000, call, "0.55"),
        quote(15, 60000, call, "0.42"),
        quote(15, 62000, call, "0.30"),
        quote(22, 60000, call, "0.40"),  # too far
        quote(15, 60000, put, "-0.40"),
        quote(15, 61000, call, "0.39", ask=None),  # nothing offered
        quote(15, 61500, call, None),  # no delta yet
    ]
    picked = rule.choose(quotes, TODAY, call, PARAMS)
    assert picked is not None and picked.contract.strike == 60000 and picked.delta == D("0.42")
    other = rule.choose(quotes, TODAY, put, PARAMS)
    assert other is not None and other.contract.kind is put
    assert rule.choose(quotes[:1], TODAY, call, PARAMS) is None


def test_choose_prefers_the_expiry_nearest_fourteen_days() -> None:
    call = rule.OptionKind.CALL
    quotes = [quote(9, 60000, call, "0.40"), quote(16, 60000, call, "0.45")]
    picked = rule.choose(quotes, TODAY, call, PARAMS)
    assert picked is not None and (picked.contract.expiry.date() - TODAY).days == 16


def test_contracts_fit_the_budget_in_whole_lots() -> None:
    held = contract(14, 60000, rule.OptionKind.CALL)
    # 0.02 a coin on a 0.01-coin contract is 0.0002 a contract.
    assert rule.contracts_for_budget(D("0.25"), D("0.02"), held) == 1250
    assert rule.contracts_for_budget(D("0.00039"), D("0.02"), held) == 1
    assert rule.contracts_for_budget(D("0.0001"), D("0.02"), held) == 0
    assert rule.contracts_for_budget(D(0), D("0.02"), held) == 0


def test_the_templates_settings_are_the_backtests() -> None:
    settings = trend_advisor.Settings(SETTINGS)
    assert settings.check_time.hour == 9 and settings.delay == timedelta(minutes=5)
    params = settings.params
    assert (params.fast_days, params.slow_days, params.max_rank) == (6, 60, 0.38)
    assert (params.min_days, params.max_days, params.target_days) == (8, 21, 14)
    assert params.target_delta == D("0.40") and params.budget == D("0.025")
    assert params.history_days >= 4 * params.slow_days and params.rank_window_days == 365


# -- the advisor, as a human sees it ---------------------------------------------------------


@dataclass
class Venues:
    """OKX's and Deribit's public HTTP on one day: the index at 09:00 fell a point a day for
    249 days to 152 (or, `rising`, rose a point a day to 399) and is `last` today; the
    volatility index was 60% for a year and is `vol` today; three calls and three puts expire
    in fifteen days."""

    last: float = 302.0
    vol: float = 0.3
    rising: bool = False
    down: bool = False
    # Deribit answers with its newest thousand hours only: forty-one days.
    short_volatility: bool = False
    offered: bool = True
    # The contract's terms as the venue defines them.
    contract_value: str = "0.01"
    seen: list[httpx.Request] = field(default_factory=list)
    history_reads: int = 0

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        if self.down:
            raise httpx.ConnectError("down", request=request)
        params = request.url.params
        if request.url.host == "www.deribit.com":
            return httpx.Response(200, json={"result": self._volatility(params)})
        assert request.url.host == "www.okx.com", request.url
        path = request.url.path
        if path == "/api/v5/market/history-index-candles":
            data: list[Any] = self._candles(params.get("after"), int(params["limit"]))
        elif path == "/api/v5/public/instruments":
            data = [self._instrument(*c) for c in self._chain()]
        elif path == "/api/v5/market/tickers":
            ask = "0.02" if self.offered else ""
            data = [{"instId": c[0], "bidPx": "0.019", "askPx": ask} for c in self._chain()]
        elif path == "/api/v5/public/opt-summary":
            data = [{"instId": c[0], "deltaBS": c[3], "delta": "9"} for c in self._chain()]
        elif path == "/api/v5/public/mark-price":
            data = [{"instId": c[0], "markPx": "0.0195"} for c in self._chain()]
        else:
            raise AssertionError(f"not a public read the advisor makes: {path}")
        return httpx.Response(200, json={"code": "0", "msg": "", "data": data})

    def _price(self, day: date) -> float:
        if day == TODAY:
            return self.last
        ago = (TODAY - day).days
        return 400.0 - ago if self.rising else 151.0 + ago

    def _candles(self, after: str | None, limit: int) -> list[list[str]]:
        """Hourly candles, newest first, older than `after`: every hour of 260 days."""
        if after is None:
            self.history_reads += 1
        newest = int(datetime(2026, 12, 3, 9, tzinfo=UTC).timestamp() * 1000)
        oldest = newest - 260 * 24 * HOUR_MS
        start = newest if after is None else int(after) - HOUR_MS
        rows = []
        for ts in range(start, max(start - limit * HOUR_MS, oldest), -HOUR_MS):
            at = datetime.fromtimestamp(ts / 1000, UTC)
            # Only the hour of the check carries the day's price; any other would mislead.
            price = self._price(at.date()) if at.hour == 9 else 1.0
            rows.append([str(ts), str(price), "0", "0", "0", "1"])
        return rows

    def _chain(self) -> list[tuple[str, str, str, str]]:
        calls = [("300", "C", "0.52"), ("320", "C", "0.41"), ("340", "C", "0.28")]
        puts = [("280", "P", "-0.52"), ("260", "P", "-0.38"), ("240", "P", "-0.25")]
        return [(f"BTC-USD-261218-{s}-{k}", s, k, d) for s, k, d in calls + puts]

    def _instrument(self, symbol: str, strike: str, kind: str, _delta: str) -> dict[str, str]:
        return {
            "instId": symbol,
            "state": "live",
            "optType": kind,
            "stk": strike,
            "expTime": str(int(EXPIRY.timestamp() * 1000)),
            "ctVal": self.contract_value,
            "ctMult": "1",
            "lotSz": "1",
            "minSz": "1",
            "tickSz": "0.0001",
        }

    def _volatility(self, params: httpx.QueryParams) -> dict[str, Any]:
        """Hourly values, newest first, a thousand a page, as Deribit pages them."""
        assert params["currency"] == "BTC" and params["resolution"] == "3600"
        start, end = int(params["start_timestamp"]), int(params["end_timestamp"])
        today = int(datetime(2026, 12, 3, 9, tzinfo=UTC).timestamp() * 1000)
        first = max(start, today - 400 * 24 * HOUR_MS)
        newest = min(end, today) // HOUR_MS * HOUR_MS
        stamps = list(range(newest, first - 1, -HOUR_MS))
        page, more = stamps[:1000], len(stamps) > 1000 and not self.short_volatility
        rows = [[ts, (self.vol if ts == today else 0.6) * 100, 0, 0, 0] for ts in reversed(page)]
        return {"data": rows, "continuation": page[-1] - 1 if more else None}


@dataclass
class Desk:
    """The warden's order path: the advisor must never reach it."""

    requests: list[Any] = field(default_factory=list)

    def handle(self, request: Any) -> Outcome:
        self.requests.append(request)
        return Outcome(str(request.get("request_id")), "refused")

    def status(self, request_id: object) -> dict[str, Any]:
        return {"request_id": request_id, "events": []}

    def recent(self) -> dict[str, Any]:
        return {"orders": []}

    def book(self) -> dict[str, Any]:
        return {"orders": []}


@dataclass
class Rig:
    venues: Venues
    tables: MemoryWardenTables
    said: list[str]
    desk: Desk
    now: datetime = DUE
    # What the warden reads of the venue's account; None when it cannot read it.
    equity: str | None = "5"
    asked_in: list[str | None] = field(default_factory=list)
    # The warden's own clock, for its limit on notices.
    warden_secs: float = 0.0

    def account(self, currency: str | None = None) -> dict[str, Any]:
        self.asked_in.append(currency)
        if self.equity is None:
            return {"currency": currency, "equity": None, "positions": [], "detail": "unread"}
        return {"currency": currency, "equity": self.equity, "positions": []}

    def start(self, settings: dict[str, Any] | None = None) -> Any:
        """The strategy as the runner makes it from the approved settings; `poll` is the turn
        its own thread takes every half minute."""
        return trend_strategy.TrendOptions(
            trend_strategy.TrendOptionsConfig(**(settings or SETTINGS))
        )

    def at(self, now: datetime) -> None:
        self.now = now

    def notices(self) -> list[str]:
        assert all(s.startswith(MARK) for s in self.said)
        return [s.removeprefix(MARK) for s in self.said]


@pytest.fixture
def rig(monkeypatch: pytest.MonkeyPatch) -> Iterator[Rig]:
    with temporary_directory() as d:
        directory = Path(d)
        (directory / "sock").mkdir()
        tables, said = MemoryWardenTables(), []
        r = Rig(Venues(), tables, said, Desk())
        server = serve(
            r.desk,  # type: ignore[arg-type]
            str(directory / "sock" / "orders.sock"),
            r.account,
            facilities=Facilities("Agent-001", tables, said.append, clock=lambda: r.warden_secs),
            commands=Commands(tables, SimpleNamespace(paused=False, close_asked=False)),  # type: ignore[arg-type]
        )
        monkeypatch.setenv("HOSTED_SANDBOX", str(directory))
        cls = trend_strategy.TrendOptions
        monkeypatch.setattr(cls, "TRANSPORT", httpx.MockTransport(r.venues.handle))
        monkeypatch.setattr(cls, "wall_clock", staticmethod(lambda: r.now))
        monkeypatch.setattr(trend_market, "PAGE_PAUSE_SECS", 0.0)
        yield r
        server.close()
        # Advice only, whatever happened: nothing was handed to the warden's order path.
        assert r.desk.requests == []


def test_nothing_happens_before_the_check_time_and_the_day_is_decided_once(rig: Rig) -> None:
    advisor = rig.start()
    rig.at(DUE - timedelta(seconds=1))
    advisor.poll()
    assert rig.said == []
    rig.at(DUE)
    advisor.poll()
    reads = rig.venues.history_reads
    rig.at(DUE + timedelta(minutes=1))
    advisor.poll()
    assert rig.venues.history_reads == reads and len(rig.said) == 1


def test_a_signal_names_the_contract_its_offer_and_the_size(rig: Rig) -> None:
    advisor = rig.start()
    advisor.poll()
    [text] = rig.notices()
    assert text.splitlines() == [
        "📈 趋势信号 2026-12-03：买入看涨期权",
        "趋势：向上（6 日均线 197 上穿 60 日均线 185，现价 302）",
        "期权贵不贵：波动率 30.0%，比过去一年里 0% 的日子高（低于 38% 才买）",
        "",
        "买哪一张",
        "合约：BTC-USD-261218-320-C",
        "行权价 320，Delta 0.41",
        # 08:00 UTC, in the zone the settings name.
        f"本地时间 12-18 {EXPIRY.astimezone(ZoneInfo('America/Vancouver')):%H:%M} 到期（剩 14 天）",
        # 0.02 a coin on a 0.01-coin contract is 0.0002 a contract, at an index of 302.
        "卖一价 0.02 BTC，每张 0.0002 BTC（约 0.06 U）",
        "",
        "买多少",
        # 2.5% of 5 BTC is 0.125 BTC.
        "按账户 5.0000 BTC 的 2.5%：625 张，约花 0.125 BTC",
        "每 1,000 U 预算：约 16556 张",
        "",
        "买入后一直拿到到期，中途不加仓、不止损。亏损最多是付出的权利金。",
        "这只是提示，程序不会下单，买不买由你决定。",
    ]
    # The warden escapes a notice: nothing in it was markup, and it fits the warden's cap.
    assert "&" not in text and len(text) <= sunshine.MAX_TEXT
    # The equity is the family's coin's, as the warden reads it from the venue.
    assert rig.asked_in == ["BTC"]


def test_the_cost_of_a_contract_follows_the_venues_definition_of_it(rig: Rig) -> None:
    rig.venues.contract_value = "0.1"
    rig.start().poll()
    [text] = rig.notices()
    assert "每张 0.002 BTC（约 0.60 U）" in text
    assert "62 张，约花 0.124 BTC" in text and "约 1655 张" in text


def test_a_cross_down_advises_the_put_nearest_the_wanted_delta(rig: Rig) -> None:
    rig.venues.rising, rig.venues.last = True, 50.0
    rig.start().poll()
    [text] = rig.notices()
    assert "买入看跌期权" in text and "趋势：向下" in text and "下穿" in text
    assert "合约：BTC-USD-261218-260-P" in text and "Delta 0.38" in text


def test_without_the_accounts_equity_the_size_is_given_per_thousand_only(rig: Rig) -> None:
    rig.equity = None
    rig.start().poll()
    [text] = rig.notices()
    assert "按账户" not in text and "每 1,000 U 预算" in text


def test_a_cross_with_dear_options_is_announced_as_skipped(rig: Rig) -> None:
    rig.venues.vol = 0.9
    advisor = rig.start()
    advisor.poll()
    [text] = rig.notices()
    assert text.splitlines() == [
        "📈 趋势掉头 2026-12-03：这次不买",
        "趋势：向上（6 日均线 197 上穿 60 日均线 185，现价 302）",
        "期权贵不贵：波动率 90.0%，比过去一年里 100% 的日子高（低于 38% 才买）",
        "期权现在偏贵，按规则跳过，等下一次掉头。",
    ]
    report = advisor.report()
    assert report_problems(report) == []
    assert report["state"] == "期权偏贵未买" and "期权偏贵" in report["summary"]
    details = [d["text"] for d in report["details"]]
    assert "在等：均线下穿，并且期权变便宜。" in details
    assert "最近提示：12-03 趋势掉头，但期权偏贵，未买。" in details


def test_a_signal_with_no_offered_contract_says_so(rig: Rig) -> None:
    rig.venues.offered = False
    rig.start().poll()
    [text] = rig.notices()
    assert "没有合适的合约" in text and "8 到 21 天后到期的合约里没有带卖价和 Delta 的" in text
    assert "BTC-USD-261218" not in text


def test_a_quiet_day_sends_nothing_and_the_report_says_what_it_waits_for(rig: Rig) -> None:
    rig.venues.last = 151.0
    advisor = rig.start()
    advisor.poll()
    assert rig.said == [] and rig.venues.history_reads == 1
    report = advisor.report()
    assert report_problems(report) == []
    assert report["summary"] == "只提示，不下单。没有信号。趋势向下，期权够便宜。"
    assert report["state"] == "没有信号"
    # Decided today: the next check is tomorrow's.
    assert report["next_at"] == "2026-12-04T09:05:00Z"
    metrics = {m["name"]: m for m in report["metrics"]}
    assert metrics["检查时的指数"]["value"] == 151.0
    assert metrics["6 日均线"]["value"] < metrics["60 日均线"]["value"]
    assert metrics["波动率"] == {"name": "波动率", "value": 0.3, "kind": "percent"}
    assert metrics["比过去一年多少日子高"]["value"] == 0.0
    assert metrics["低于多少才买"]["value"] == 0.38
    assert [d["text"] for d in report["details"]] == [
        "12-03 的结论：**没有信号**。",
        "在等：均线上穿。",
        "最近提示：还没有发过。",
        "数据读取于 {at: 2026-12-03T09:05:00Z}。",
    ]


def test_missing_data_is_tried_again_five_minutes_later(rig: Rig) -> None:
    advisor = rig.start()
    rig.venues.down = True
    advisor.poll()
    asked = len(rig.venues.seen)
    rig.at(DUE + timedelta(minutes=1))
    advisor.poll()  # too soon to retry
    assert len(rig.venues.seen) == asked and rig.said == []
    rig.venues.down = False
    rig.at(DUE + timedelta(minutes=6))
    advisor.poll()
    assert len(rig.said) == 1 and "买入看涨期权" in rig.said[0]


def test_a_day_without_data_is_given_up_after_45_minutes_and_said_once(rig: Rig) -> None:
    advisor = rig.start()
    rig.venues.down = True
    advisor.poll()
    rig.at(DUE + trend_advisor.GIVE_UP_AFTER)
    advisor.poll()
    asked = len(rig.venues.seen)
    rig.at(DUE + trend_advisor.GIVE_UP_AFTER + timedelta(minutes=10))
    advisor.poll()
    assert len(rig.venues.seen) == asked
    assert rig.notices() == [
        "⚠️ 趋势信号 2026-12-03 没算出来\n"
        "今天不给结论，明天照常检查。\n"
        "原因：网络请求失败（ConnectError）"
    ]
    report = advisor.report()
    assert report_problems(report) == []
    assert report["state"] == "数据没取到" and "还没有结论" in report["summary"]
    assert report["next_at"] == "2026-12-04T09:05:00Z"


def test_a_history_with_a_gap_is_named_in_the_failure_notice(rig: Rig) -> None:
    rig.at(DUE + trend_advisor.GIVE_UP_AFTER)
    rig.venues.short_volatility = True
    rig.start().poll()
    [text] = rig.notices()
    assert "没算出来" in text and "原因：波动率历史 365 天里只有 41 天" in text


def test_a_start_long_after_the_check_time_says_nothing_that_day(rig: Rig) -> None:
    advisor = rig.start()
    rig.at(DUE + timedelta(hours=SETTINGS["catchup_hours"], minutes=1))
    advisor.poll()
    # It looked once, for its report, and advised nothing.
    assert rig.said == [] and rig.venues.history_reads == 1
    report = advisor.report()
    assert report["state"] == "有信号" and report["next_at"] == "2026-12-04T09:05:00Z"
    assert "最近提示：还没有发过。" in [d["text"] for d in report["details"]]
    rig.at(DUE + timedelta(days=1))
    advisor.poll()
    assert rig.venues.history_reads == 2


def test_before_the_days_check_the_report_shows_yesterdays_verdict(rig: Rig) -> None:
    advisor = rig.start()
    assert advisor.report()["state"] == "读取中"
    assert report_problems(advisor.report()) == []
    rig.at(DUE + timedelta(hours=20))  # 05:05 the next day, before that day's check
    advisor.poll()
    report = advisor.report()
    assert rig.said == [] and report_problems(report) == []
    assert report["details"][0]["text"] == "12-03 的结论：**有信号，已发提示**。"
    assert report["next_at"] == "2026-12-04T09:05:00Z"


def test_a_restart_on_a_signal_day_does_not_say_the_day_again_and_remembers_the_notice(
    rig: Rig,
) -> None:
    rig.start().poll()
    assert len(rig.said) == 1
    assert json.loads(rig.tables.state["state"]) == {
        "done": "2026-12-03",
        "notice": {"day": "2026-12-03", "verdict": "BUY", "symbol": "BTC-USD-261218-320-C"},
    }
    again = rig.start()
    rig.at(DUE + timedelta(minutes=30))
    again.poll()
    again.poll()
    assert len(rig.said) == 1
    report = again.report()
    assert report_problems(report) == []
    assert report["state"] == "有信号" and report["next_at"] == "2026-12-04T09:05:00Z"
    assert "最近提示：12-03 建议买入 BTC-USD-261218-320-C。" in [
        d["text"] for d in report["details"]
    ]


def test_while_its_memory_cannot_be_read_it_does_not_say_the_day(rig: Rig) -> None:
    rig.start().poll()
    again = rig.start()
    rig.tables.down = True
    rig.at(DUE + timedelta(minutes=10))
    again.poll()
    assert len(rig.said) == 1
    # Read again five minutes later: the day was decided before the restart.
    rig.tables.down = False
    rig.at(DUE + timedelta(minutes=15))
    again.poll()
    assert len(rig.said) == 1


def test_a_notice_the_warden_refuses_is_sent_again_five_minutes_later(rig: Rig) -> None:
    advisor = rig.start()
    # The warden's limit on notices is reached: it refuses the day's.
    for _ in range(NOTICES_PER_HOUR):
        assert sunshine.notify("占位")
    rig.said.clear()
    advisor.poll()
    assert rig.said == [] and "state" not in rig.tables.state
    rig.warden_secs = 3600.0
    rig.at(DUE + timedelta(minutes=5))
    advisor.poll()
    assert len(rig.said) == 1 and "买入看涨期权" in rig.said[0]
    assert json.loads(rig.tables.state["state"])["done"] == "2026-12-03"


def test_a_setting_the_advisor_does_not_read_keeps_it_from_starting(rig: Rig) -> None:
    with pytest.raises(ValueError, match="unknown settings for the trend advisor: check_time"):
        rig.start({**SETTINGS, "check_time": "09:00"})
    with pytest.raises(ValueError, match="missing settings for the trend advisor: budget"):
        rig.start({k: v for k, v in SETTINGS.items() if k != "budget"})


def test_in_a_hosted_node_the_bundle_starts_reports_itself_and_hands_its_warden_no_order() -> None:
    # The node's egress allows the stand-in OKX only: the advisor has no volatility index.
    okx = FakeOkx([], index=lambda _day: "100")
    tables, said, desk = MemoryWardenTables(), [], Desk()
    asked: list[str | None] = []

    def account(currency: str | None = None) -> dict[str, Any]:
        asked.append(currency)
        return {"currency": currency, "equity": "5", "positions": []}

    with temporary_directory() as d:
        directory = Path(d)
        (directory / "sock").mkdir()
        server = serve(
            desk,  # type: ignore[arg-type]
            str(directory / "sock" / "orders.sock"),
            account,
            facilities=Facilities("Agent-001", tables, said.append),
            commands=Commands(tables, SimpleNamespace(paused=False, close_asked=False)),  # type: ignore[arg-type]
        )
        node = HostedNode(
            directory, BUNDLE, TEMPLATE["entry"], json.loads(BUNDLE["settings.json"]), okx
        )
        try:
            deadline = wall.monotonic() + 90
            while tables.report is None and wall.monotonic() < deadline:
                wall.sleep(0.2)
            assert tables.report is not None, node.tail(60)
            assert report_problems(tables.report) == []
            assert tables.report["summary"].startswith("只提示，不下单。")
            # Its node read the account in the coin its market declares.
            assert "BTC" in asked
            wall.sleep(5)
            assert "Traceback" not in node.tail(400), node.tail(60)
        finally:
            node.close()
            server.close()
    okx.close()
    assert desk.requests == [] and said == []
