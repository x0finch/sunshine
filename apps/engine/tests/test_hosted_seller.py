"""The option seller's template, as the console offers it, in the real runner's node.

Its bundle is all its code: the node can import nothing of the service but the platform
interface (`tests.hosted_node`).

Only the outside world is stood in for: the venue's public API (`FakeOkx`, through the real
egress proxy) and the strategy's warden on `orders.sock`, which records what it is handed
and keeps the strategy's memory and notices as a warden does (`Facilities`).
"""

from __future__ import annotations

import copy
import json
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from arb.hosted.commands import Commands
from arb.hosted.desk import Outcome
from arb.hosted.facilities import Facilities
from arb.hosted.fake_okx import FakeOkx, rehearsal_index, rehearsal_options
from arb.hosted.warden import serve
from arb.items.contracts import report_problems
from arb.store.warden_tables import MemoryWardenTables, Press
from tests.hosted_node import HostedNode, temporary_directory

# The release's template, as the console offers it to a human.
TEMPLATE_FILE = Path(__file__).resolve().parents[3] / "contracts/templates/sma_strike.json"
TEMPLATE = json.loads(TEMPLATE_FILE.read_text())
BUNDLE: dict[str, str] = TEMPLATE["files"]
SETTINGS: dict[str, Any] = json.loads(BUNDLE["settings.json"])
# A coin-margined BTC option is 0.01 BTC: 0.05 BTC at leverage 1 sells 5.
EQUITY = "0.05"


@dataclass
class Warden:
    """Takes the code's requests and answers each as the warden does when it hands an item to
    the signer; nothing fills. An item waits for a human's approval until `approve` (the
    signer sends it to the venue) or `undo`; an open stays working until a cancel names it."""

    requests: list[dict[str, Any]] = field(default_factory=list)
    equity: str = EQUITY
    working: dict[str, dict[str, Any]] = field(default_factory=dict)
    canceled: set[str] = field(default_factory=set)
    # The signer's receipts by request id, after the warden's answer.
    receipts: dict[str, list[dict[str, str]]] = field(default_factory=dict)
    # What the venue holds on the subaccount, as the warden reads it.
    positions: list[dict[str, str]] = field(default_factory=list)
    # Why the warden's read of the venue failed, while it fails.
    unread: str | None = None

    def fill(self, request_id: str, size: str, price: str = "0.015") -> None:
        """The signer sent the order and the venue filled it whole."""
        self.approve(request_id)
        self.receipts[request_id].append(
            {"status": "filled", "fill": {"size": size, "avg_price": price}}  # type: ignore[dict-item]
        )
        self.working.pop(request_id, None)

    def approve(self, request_id: str) -> None:
        self.receipts.setdefault(request_id, []).extend(
            [{"status": "accepted"}, {"status": "sent"}, {"status": "working"}]
        )

    def undo(self, request_id: str) -> None:
        self.receipts.setdefault(request_id, []).extend(
            [{"status": "accepted"}, {"status": "voided", "detail": "undone in Telegram"}]
        )
        self.working.pop(request_id, None)

    def kinds(self) -> list[str]:
        return [r["action"]["kind"] for r in self.requests]

    def handle(self, request: Any) -> Outcome:
        self.requests.append(request)
        rid = request["request_id"]
        action = request["action"]
        if action["kind"] == "open":
            self.working[rid] = action["order"]
        elif action["kind"] == "cancel":
            # As the warden's desk answers a cancel; the open's receipt then confirms it.
            self.working.pop(action["parent"], None)
            self.canceled.add(action["parent"])
            return Outcome(rid, "canceled", order_id=f"item-{action['parent']}")
        return Outcome(rid, "submitted", order_id=f"item-{rid}")

    def cancels(self) -> list[str]:
        return [r["action"]["parent"] for r in self.requests if r["action"]["kind"] == "cancel"]

    def opens(self) -> list[str]:
        return [r["request_id"] for r in self.requests if r["action"]["kind"] == "open"]

    def _events(self, request_id: str) -> list[dict[str, str]]:
        events = [{"status": "submitted"}, *self.receipts.get(request_id, [])]
        if request_id in self.canceled:
            events.append({"status": "canceled"})
        return events

    def status(self, request_id: object) -> dict[str, Any]:
        return {"request_id": request_id, "events": self._events(str(request_id))}

    def recent(self) -> dict[str, Any]:
        orders = [
            {
                "request_id": r["request_id"],
                "order_id": f"item-{r['request_id']}",
                "events": self._events(r["request_id"]),
            }
            for r in reversed(self.requests)
            if r["action"]["kind"] != "cancel"
        ]
        return {"orders": orders}

    def book(self) -> dict[str, Any]:
        """What a restarted node learns of its working orders, as the warden reports them."""
        return {
            "orders": [
                {
                    "request_id": rid,
                    "item": f"item-{rid}",
                    "follow": f"item-{rid}",
                    "instrument": order["instrument"],
                    "side": order["side"],
                    "size": order["size"],
                    "price": order["price"],
                    "filled": "0",
                    "own_filled": "0",
                    "seen": 0,
                }
                for rid, order in self.working.items()
            ]
        }

    def account(self) -> dict[str, Any]:
        if self.unread is not None:
            # As the warden answers when the venue does not: nothing held is known.
            return {"currency": "BTC", "equity": None, "positions": [], "detail": self.unread}
        return {"currency": "BTC", "equity": self.equity, "positions": self.positions}


@dataclass
class Seller:
    directory: Path
    okx: FakeOkx
    warden: Warden
    tables: MemoryWardenTables
    said: list[str]
    today: date
    started: datetime
    put: str
    # The other option the venue lists: the put at the money.
    other: str = ""
    nodes: list[HostedNode] = field(default_factory=list)
    # The template's settings, but decided now: the check time is the start of this hour, on
    # the hour like the candles.
    settings: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.settings = {**copy.deepcopy(SETTINGS), "check_time_utc": f"{self.started:%H}:00"}

    def start(self, settings: dict[str, Any] | None = None) -> HostedNode:
        node = HostedNode(
            self.directory, BUNDLE, TEMPLATE["entry"], settings or self.settings, self.okx
        )
        self.nodes.append(node)
        return node

    def wait(self, done: Any, secs: float = 90.0) -> None:
        deadline = time.monotonic() + secs
        while time.monotonic() < deadline:
            if done():
                return
            time.sleep(0.2)
        tail = self.nodes[-1].tail(60) if self.nodes else ""
        raise AssertionError(f"timed out; said={self.said}\n{tail}")


@pytest.fixture
def seller(tmp_path: Path) -> Iterator[Seller]:
    now = datetime.now(UTC)
    today = now.date()
    # The rehearsal's venue: thirty days at 90,000 and today at 100,000, so spot is above its
    # average and the put struck nearest the average, out of the money, is sold.
    put, at_the_money = rehearsal_options(now)
    okx = FakeOkx(
        [put, at_the_money],
        index=rehearsal_index(today),
        deltas={put: "-0.2", at_the_money: "-0.5"},
    )
    warden, tables, said = Warden(), MemoryWardenTables(), []
    with temporary_directory() as d:
        directory = Path(d)
        (directory / "sock").mkdir()
        server = serve(
            warden,
            str(directory / "sock" / "orders.sock"),
            warden.account,
            facilities=Facilities("Agent-001", tables, said.append),
            # Its pause and close act on the warden's guard, which this test does not run.
            commands=Commands(tables, SimpleNamespace(paused=False, close_asked=False)),  # type: ignore[arg-type]
        )
        s = Seller(directory, okx, warden, tables, said, today, now, put, at_the_money)
        yield s
        for node in s.nodes:
            node.close()
        server.close()
    okx.close()


def test_the_built_in_seller_decides_its_day_in_a_hosted_node_and_sends_its_open_to_the_warden(
    seller: Seller,
) -> None:
    seller.start()
    seller.wait(lambda: seller.warden.requests)
    [request] = seller.warden.requests
    action = request["action"]
    assert action["kind"] == "open"
    order = action["order"]
    assert (order["instrument"], order["side"], order["size"]) == (seller.put, "sell", "5")
    # The day is not done until the open is: it is kept as begun, not decided.
    kept = seller.tables.state["decision"]
    assert f'"day": "{seller.today}"' in kept and '"done": false' in kept


def test_a_day_decided_is_not_decided_again_after_a_restart(seller: Seller) -> None:
    # Too little equity for one contract: the day is decided as a skip.
    seller.warden.equity = "0.001"
    first = seller.start()
    seller.wait(lambda: any("SKIP" in s for s in seller.said))
    assert '"done": true' in seller.tables.state["decision"]
    first.close()
    seller.start()
    time.sleep(15)
    assert len([s for s in seller.said if "SKIP" in s]) == 1
    assert seller.warden.requests == []


def test_without_its_memory_the_seller_does_not_decide(seller: Seller) -> None:
    seller.tables.down = True
    seller.start()
    time.sleep(20)
    assert seller.warden.requests == []
    assert not any("SKIP" in s or "OPEN" in s for s in seller.said)


def test_a_restart_while_its_open_waits_for_approval_cancels_it_before_deciding_again(
    seller: Seller,
) -> None:
    first = seller.start()
    seller.wait(lambda: seller.warden.working)
    [waiting] = seller.warden.working
    first.close()
    seller.start()
    # The restarted node cancels what it finds working, and only then decides the day again.
    seller.wait(lambda: len(seller.warden.opens()) == 2, secs=120)
    kinds = [r["action"]["kind"] for r in seller.warden.requests]
    assert kinds == ["open", "cancel", "open"]
    assert seller.warden.cancels() == [waiting]
    assert list(seller.warden.working) == [seller.warden.opens()[1]]


def test_a_setting_the_seller_does_not_read_keeps_it_from_starting(seller: Seller) -> None:
    node = seller.start({**seller.settings, "check_time": f"{seller.started:%H}:00"})
    seller.wait(lambda: "unknown settings for the option seller: check_time" in node.tail(200))
    time.sleep(5)
    assert seller.warden.requests == []


def test_with_the_templates_own_settings_the_seller_starts_and_keeps_its_book(
    seller: Seller,
) -> None:
    node = seller.start(SETTINGS)
    seller.wait(lambda: "book" in seller.tables.state)
    assert json.loads(seller.tables.state["book"]) == {}
    assert "unknown settings" not in node.tail(200)


def test_on_its_first_start_the_seller_takes_the_short_the_venue_holds_as_its_own(
    seller: Seller,
) -> None:
    # The old app sold three of the put before the seller ran on this subaccount.
    held = {"instrument": f"{seller.put}.OKX", "contracts": "-3", "avg_price": "0.015"}
    seller.warden.positions.append(held)
    first = seller.start()
    seller.wait(lambda: "book" in seller.tables.state)
    assert json.loads(seller.tables.state["book"]) == {f"{seller.put}.OKX": "-3"}
    # Said once the book is kept.
    seller.wait(lambda: any(f"first start: holding -3 {seller.put}.OKX" in s for s in seller.said))
    # Holding it, it opens nothing beside it.
    time.sleep(10)
    assert seller.warden.opens() == []
    # Restarted, it reads its book from its memory and says nothing of a first start again.
    first.close()
    seller.start()
    time.sleep(10)
    assert len([s for s in seller.said if "first start" in s]) == 1
    assert seller.warden.opens() == []


def _short(seller: Seller, contracts: str, symbol: str | None = None) -> dict[str, str]:
    symbol = symbol or seller.put
    return {"instrument": f"{symbol}.OKX", "contracts": contracts, "avg_price": "0.015"}


def test_the_seller_owns_only_the_short_options_of_its_kind_and_leaves_a_long_alone(
    seller: Seller,
) -> None:
    seller.warden.positions += [_short(seller, "-3"), _short(seller, "2", seller.other)]
    seller.start()
    seller.wait(lambda: "book" in seller.tables.state)
    assert json.loads(seller.tables.state["book"]) == {f"{seller.put}.OKX": "-3"}
    # It holds its short and decides the day on it: no open beside it, no stall.
    seller.wait(lambda: any("HOLD" in s for s in seller.said))
    assert seller.warden.opens() == []


def test_with_two_shorts_of_its_kind_the_seller_does_not_decide_and_says_why_once(
    seller: Seller,
) -> None:
    seller.warden.positions += [_short(seller, "-3"), _short(seller, "-1", seller.other)]
    seller.start()
    seller.wait(lambda: any("more than one short" in s for s in seller.said))
    time.sleep(15)
    assert len([s for s in seller.said if "more than one short" in s]) == 1
    assert "book" not in seller.tables.state
    assert seller.warden.requests == []
    assert not any("HOLD" in s or "OPEN" in s for s in seller.said)


def test_a_short_whose_instrument_is_not_loaded_is_said_once_and_nothing_is_decided(
    seller: Seller,
) -> None:
    unlisted = f"BTC-USD-{seller.today + timedelta(days=30):%y%m%d}-50000-P"
    seller.warden.positions.append(_short(seller, "-1", unlisted))
    seller.start()
    seller.wait(lambda: any("is held but not loaded" in s for s in seller.said))
    time.sleep(15)
    assert len([s for s in seller.said if "is held but not loaded" in s]) == 1
    assert "book" not in seller.tables.state
    assert seller.warden.requests == []


def test_a_close_now_while_it_runs_is_in_its_book_at_its_next_decision(seller: Seller) -> None:
    seller.warden.positions.append(_short(seller, "-3"))
    seller.start()
    seller.wait(lambda: any("HOLD" in s for s in seller.said))
    # 立刻平仓: the warden's own closes buy the short back; none of them is the seller's order.
    seller.warden.positions.clear()
    time.sleep(5)
    assert seller.warden.opens() == []
    # Its next decision, as on the next day at its check time: no decision kept for the day.
    del seller.tables.state["decision"]
    # It reads the venue again before deciding, finds itself flat, and sells the day's put.
    seller.wait(lambda: seller.warden.opens(), secs=90)
    assert json.loads(seller.tables.state["book"]) == {}
    assert any(f"its book said -3 {seller.put}.OKX" in s for s in seller.said)
    [request] = seller.warden.requests
    assert request["action"]["order"]["instrument"] == seller.put


def test_an_open_filled_while_the_seller_was_down_is_in_its_book_and_never_sold_twice(
    seller: Seller,
) -> None:
    first = seller.start()
    seller.wait(lambda: seller.warden.working)
    [opened] = seller.warden.working
    assert json.loads(seller.tables.state["book"]) == {}
    first.close()
    # While no node runs, the human approves the open and the venue fills it.
    seller.warden.fill(opened, "5")
    seller.warden.positions.append(_short(seller, "-5"))
    seller.start()
    seller.wait(lambda: json.loads(seller.tables.state["book"]) != {})
    assert json.loads(seller.tables.state["book"]) == {f"{seller.put}.OKX": "-5"}
    assert any(f"the venue holds -5 {seller.put}.OKX" in s for s in seller.said)
    time.sleep(10)
    assert seller.warden.opens() == [opened]


def test_a_failed_read_of_the_venue_is_never_taken_as_flat_and_is_tried_again(
    seller: Seller,
) -> None:
    seller.warden.positions.append(_short(seller, "-3"))
    seller.warden.unread = "the account could not be read (ReadTimeout)"
    node = seller.start()
    seller.wait(lambda: "the venue's positions are not known" in node.tail(200))
    time.sleep(5)
    assert "book" not in seller.tables.state
    assert seller.warden.requests == []
    seller.warden.unread = None
    seller.wait(lambda: "book" in seller.tables.state)
    assert json.loads(seller.tables.state["book"]) == {f"{seller.put}.OKX": "-3"}
    time.sleep(5)
    assert seller.warden.opens() == []


def test_after_a_close_now_its_restart_finds_its_book_flat_as_the_venue_is(
    seller: Seller,
) -> None:
    seller.warden.positions.append(_short(seller, "-3"))
    first = seller.start()
    seller.wait(lambda: "book" in seller.tables.state)
    first.close()
    # 立刻平仓: the warden's own closes bought the short back; the seller saw none of them.
    seller.warden.positions.clear()
    seller.start()
    seller.wait(lambda: json.loads(seller.tables.state["book"]) == {})
    assert any(f"its book said -3 {seller.put}.OKX" in s for s in seller.said)


def _panel(seller: Seller) -> dict[str, Any]:
    return seller.tables.panel or {"defaults": [], "commands": []}


def test_asked_for_a_report_the_seller_says_what_it_holds_bets_on_and_when_it_decides_next(
    seller: Seller,
) -> None:
    seller.warden.positions.append(_short(seller, "-3"))
    seller.start()
    # Asked once right after it starts.
    seller.wait(lambda: seller.tables.made_at is not None, secs=30)
    first = seller.tables.made_at
    seller.wait(lambda: any("HOLD" in s for s in seller.said))
    # 刷新 on the run page, once the day is decided.
    seller.tables.asked_at = datetime.now(UTC)
    seller.wait(lambda: seller.tables.made_at != first, secs=30)
    report = seller.tables.report
    assert report is not None and report_problems(report) == []
    strike = int(seller.put.split("-")[3])
    expiry = datetime.strptime(seller.put.split("-")[2], "%y%m%d").replace(hour=8, tzinfo=UTC)
    days = (expiry - datetime.now(UTC)).days
    assert report["summary"] == f"持有 3 张 {strike} 看跌空单，剩 {days} 天到期"
    # The day is decided, so it decides next at tomorrow's check time.
    tomorrow = datetime.combine(seller.today + timedelta(days=1), seller.started.time(), UTC)
    assert report["next_at"] == f"{tomorrow:%Y-%m-%dT%H}:00:00Z"
    [position] = report["positions"]
    assert (position["instrument"], position["side"]) == (seller.put, "short")
    assert position["expires_at"] == f"{expiry:%Y-%m-%dT%H:%M:%SZ}"
    assert position["size"] == {"value": 3, "kind": "count", "unit": "张"}
    assert position["note"] == f"赌到期前 BTC 不跌破 {strike:,}"
    # Spot 100,000 against the put's strike; 0.03 BTC sold on 0.05 BTC of equity.
    assert [(m["name"], m["value"]) for m in report["metrics"]] == [
        ("现价", 100000),
        ("距行权价", pytest.approx((100000 - strike) / 100000)),
        ("名义", 0.03),
        ("实际杠杆", pytest.approx(0.6)),
    ]
    assert "·" not in json.dumps(report, ensure_ascii=False)


def test_a_leverage_the_human_chooses_is_kept_and_sizes_its_next_open_even_after_a_restart(
    seller: Seller,
) -> None:
    seller.warden.positions.append(_short(seller, "-3"))
    first = seller.start()
    seller.wait(lambda: any("HOLD" in s for s in seller.said))
    # Its panel: its own commands after the platform's.
    seller.wait(lambda: len(_panel(seller)["commands"]) == 3, secs=30)
    panel = _panel(seller)
    assert [c["command"] for c in panel["defaults"]] == ["pause", "close"]
    leverage, expiry, spread = panel["commands"]
    assert (leverage["description"], leverage["current"]) == ("杠杆", "1")
    assert [b["callback_data"] for b in leverage["inline_keyboard"][0]] == ["1", "1.5", "2"]
    assert (expiry["description"], expiry["current"]) == ("到期天数", "14")
    assert (spread["description"], spread["current"]) == ("价差上限", "0.25")
    # A human presses 2 倍, approved with a passkey and held; the press reaches the strategy.
    seller.tables.presses.append(Press("ab" * 32, "leverage", "2"))
    seller.wait(lambda: "ab" * 32 in seller.tables.answers, secs=30)
    assert seller.tables.answers["ab" * 32] == {"text": "杠杆改为 2 倍，下次开仓起生效"}
    assert json.loads(seller.tables.state["choices"]) == {"leverage": "2"}
    seller.wait(lambda: _panel(seller)["commands"][0]["current"] == "2", secs=30)
    assert seller.warden.opens() == []
    first.close()
    # The short is bought back; the next day the restarted seller sells twice as many.
    seller.warden.positions.clear()
    del seller.tables.state["decision"]
    seller.start()
    seller.wait(lambda: seller.warden.opens(), secs=90)
    [request] = seller.warden.requests
    assert request["action"]["order"]["size"] == "10"


STEP_SECS = 3


def _quick(seller: Seller) -> None:
    """The chaser steps every few seconds and the clock ticks each second, to keep it short."""
    seller.settings["chaser"]["step_secs"] = STEP_SECS
    seller.settings["clock_interval_secs"] = 1


def test_an_open_approved_after_several_steps_is_repriced_as_the_same_open_only_once_placed(
    seller: Seller,
) -> None:
    _quick(seller)
    seller.start()
    seller.wait(lambda: seller.warden.requests)
    [opened] = seller.warden.opens()
    # The human takes longer than several steps: the strategy leaves its open alone meanwhile.
    time.sleep(4 * STEP_SECS)
    assert seller.warden.kinds() == ["open"]
    seller.warden.approve(opened)
    seller.wait(lambda: len(seller.warden.requests) == 2, secs=60)
    reprice = seller.warden.requests[1]
    # A new price for the same open, not a cancel and a second open the gate would refuse.
    assert reprice["action"]["kind"] == "reprice"
    assert reprice["action"]["parent"] == opened
    first_price = seller.warden.requests[0]["action"]["order"]["price"]
    assert reprice["action"]["price"] < first_price
    # The new price waits for the human too, and nothing moves until it is at the venue.
    time.sleep(4 * STEP_SECS)
    assert seller.warden.kinds() == ["open", "reprice"]
    seller.warden.approve(reprice["request_id"])
    seller.wait(lambda: len(seller.warden.requests) == 3, secs=60)
    assert seller.warden.kinds() == ["open", "reprice", "reprice"]
    assert seller.warden.requests[2]["action"]["parent"] == opened
    assert seller.warden.cancels() == []


def test_an_open_the_human_undoes_ends_the_day_with_one_notice_and_no_other_open(
    seller: Seller,
) -> None:
    _quick(seller)
    seller.start()
    seller.wait(lambda: seller.warden.requests)
    [opened] = seller.warden.opens()
    seller.warden.undo(opened)
    seller.wait(lambda: any("not approved" in s for s in seller.said), secs=60)
    time.sleep(4 * STEP_SECS)
    assert seller.warden.kinds() == ["open"]
    [said] = [s for s in seller.said if "not approved" in s]
    assert "voided" in said and "no other open today" in said
    kept = seller.tables.state["decision"]
    assert f'"day": "{seller.today}"' in kept and '"done": true' in kept
