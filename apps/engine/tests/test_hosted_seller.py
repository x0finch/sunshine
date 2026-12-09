"""The built-in option seller as a hosted strategy, in the real runner's node.

Only the outside world is stood in for: the venue's public API (`FakeOkx`, through the real
egress proxy) and the strategy's warden on `orders.sock`, which records what it is handed
and keeps the strategy's memory and notices as a warden does (`Facilities`).
"""

from __future__ import annotations

import shutil
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import yaml

from arb.hosted.desk import Outcome
from arb.hosted.facilities import Facilities
from arb.hosted.fake_okx import FakeOkx
from arb.hosted.warden import serve
from arb.store.warden_tables import MemoryWardenTables
from tests.hosted_node import HostedNode, temporary_directory

REPO_CONFIG = Path(__file__).resolve().parents[1] / "config"
BUNDLE = {
    "strategy.py": (
        "from arb.runtime.hosted_seller import HostedSeller as SmaStrike\n"
        "from arb.runtime.hosted_seller import HostedSellerConfig as SmaStrikeConfig\n"
    )
}
# A coin-margined BTC option is 0.01 BTC: 0.05 BTC at leverage 1 sells 5.
EQUITY = "0.05"


@dataclass
class Warden:
    """Takes the code's requests and answers each as placed; places nothing."""

    requests: list[dict[str, Any]] = field(default_factory=list)
    equity: str = EQUITY

    def handle(self, request: Any) -> Outcome:
        self.requests.append(request)
        rid = request["request_id"]
        return Outcome(rid, "submitted", order_id=f"item-{rid}")

    def status(self, request_id: object) -> dict[str, Any]:
        return {"request_id": request_id, "events": []}

    def recent(self) -> dict[str, Any]:
        return {"orders": []}

    def book(self) -> dict[str, Any]:
        return {"orders": []}

    def account(self) -> dict[str, Any]:
        return {"currency": "BTC", "equity": self.equity, "positions": [], "opens": []}


@dataclass
class Seller:
    directory: Path
    okx: FakeOkx
    warden: Warden
    tables: MemoryWardenTables
    said: list[str]
    config: Path
    today: date
    put: str
    nodes: list[HostedNode] = field(default_factory=list)

    def start(self) -> HostedNode:
        node = HostedNode(
            self.directory,
            BUNDLE,
            "strategy:SmaStrike",
            {"settings_file": "strategy.test.yaml"},
            self.okx,
            env={"ARB_CONFIG_DIR": str(self.config)},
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
    expiry = now + timedelta(days=14)
    put = f"BTC-USD-{expiry:%y%m%d}-90000-P"
    at_the_money = f"BTC-USD-{expiry:%y%m%d}-100000-P"
    # Thirty days at 90,000 and today at 100,000: spot above its average, so sell the put
    # struck nearest the average, which is out of the money.
    okx = FakeOkx(
        [put, at_the_money],
        index=lambda day: "100000" if day == today else "90000",
        deltas={put: "-0.2", at_the_money: "-0.5"},
    )
    config = tmp_path / "config"
    config.mkdir()
    shutil.copy(REPO_CONFIG / "risk.yaml", config / "risk.yaml")
    settings = yaml.safe_load((REPO_CONFIG / "strategy.sma_strike.yaml").read_text())
    # Decided now: the check time is the start of this hour, on the hour like the candles.
    settings["check_time_utc"] = f"{now:%H}:00"
    (config / "strategy.test.yaml").write_text(yaml.safe_dump(settings))
    warden, tables, said = Warden(), MemoryWardenTables(), []
    with temporary_directory() as d:
        directory = Path(d)
        (directory / "sock").mkdir()
        server = serve(
            warden,
            str(directory / "sock" / "orders.sock"),
            warden.account,
            facilities=Facilities("Agent-001", tables, said.append),
        )
        s = Seller(directory, okx, warden, tables, said, config, today, put)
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
