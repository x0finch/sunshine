from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.core.types import Intent, OptionContract, OptionKind, OrderIntent
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient, decimal_text, timestamp
from arb.items.codec import GENESIS, ChainBroken, ChainHead, seal, verify

STRATEGY_KEY = Ed25519PrivateKey.generate()
RECEIPT_KEY = Ed25519PrivateKey.generate()
NOW = datetime(2026, 12, 8, 9, 0, 0, 123456, tzinfo=UTC)


class MemoryTables:
    def __init__(self) -> None:
        self.items: list[tuple[dict[str, Any], str, int]] = []
        self.receipt_rows: list[dict[str, Any]] = []
        self.head: ChainHead | None = None

    def max_nonce(self, strategy: str) -> int | None:
        nonces = [n for _, s, n in self.items if s == strategy]
        return max(nonces) if nonces else None

    def insert_item(self, sealed: Any, strategy: str, nonce: int) -> None:
        self.items.append((dict(sealed), strategy, nonce))

    def receipts(self) -> list[dict[str, Any]]:
        return list(self.receipt_rows)

    def known_head(self) -> ChainHead | None:
        return self.head

    def remember_head(self, head: ChainHead) -> None:
        if self.head is None or self.head.seq < head.seq:
            self.head = head

    def sign(self, status: str, item: str, **extra: Any) -> None:
        prev = self.receipt_rows[-1]["id"] if self.receipt_rows else GENESIS
        body = {
            "version": 1,
            "type": "receipt",
            "seq": len(self.receipt_rows),
            "prev": prev,
            "ts": "2026-12-08T09:00:00Z",
            "status": status,
            "item": item,
            **extra,
        }
        self.receipt_rows.append(seal(body, RECEIPT_KEY))


def client(tables: MemoryTables) -> ItemClient:
    return ItemClient(
        tables,
        "SmaStrike-001",
        STRATEGY_KEY,
        RECEIPT_KEY.public_key(),
        "preview",
        "sma",
        now=lambda: NOW,
    )


def intent(kind: Intent, contracts: str = "12", price: str = "0.01550") -> OrderIntent:
    contract = OptionContract(
        instrument_id="BTC-USD-261218-92000-P",
        family="BTC-USD",
        kind=OptionKind.PUT,
        strike=Decimal(92000),
        expiry=datetime(2026, 12, 18, 8, tzinfo=UTC),
        multiplier=Decimal("0.01"),
        lot_size=Decimal(1),
        min_quantity=Decimal(1),
        price_tick=Decimal("0.0005"),
    )
    return OrderIntent("c1", kind, contract, Decimal(contracts), Decimal(price))


def test_items_are_signed_numbered_and_valid() -> None:
    tables = MemoryTables()
    c = client(tables)
    first = c.submit({"kind": "cancel", "parent": "a" * 64})
    second = c.submit({"kind": "cancel", "parent": "b" * 64})
    (a, _, n0), (b, _, n1) = tables.items
    assert (n0, n1) == (0, 1)
    assert a["id"] == first and b["id"] == second
    assert verify(a, STRATEGY_KEY.public_key())
    assert a["body"]["expires_at"] == "2026-12-08T09:15:00Z"
    assert client(tables).submit({"kind": "cancel", "parent": "c" * 64})
    assert tables.items[-1][2] == 2


def test_decimals_and_times_take_the_contract_form() -> None:
    assert decimal_text(Decimal("0.01550")) == "0.0155"
    assert decimal_text(Decimal("12.0")) == "12"
    assert decimal_text(Decimal("1E+1")) == "10"
    with pytest.raises(ValueError, match="negative"):
        decimal_text(Decimal("-1"))
    assert timestamp(NOW) == "2026-12-08T09:00:00Z"


def test_states_follow_verified_receipts_and_move_the_head() -> None:
    tables = MemoryTables()
    c = client(tables)
    item = c.submit({"kind": "cancel", "parent": "a" * 64})
    tables.sign("accepted", item)
    tables.sign("filled", item, fill={"size": "12", "avg_price": "0.0155"})
    state = c.states()[item]
    assert state.status == "filled"
    assert state.statuses == ["accepted", "filled"]
    assert (state.filled, state.avg_price) == ("12", "0.0155")
    assert tables.head is not None and tables.head.seq == 1


def test_a_cut_or_rewritten_chain_is_refused() -> None:
    tables = MemoryTables()
    c = client(tables)
    item = c.submit({"kind": "cancel", "parent": "a" * 64})
    tables.sign("accepted", item)
    tables.sign("sent", item)
    c.states()
    tables.receipt_rows.pop()
    with pytest.raises(ChainBroken):
        c.states()
    tables.receipt_rows.append(seal({**tables.receipt_rows[0]["body"], "seq": 1}, STRATEGY_KEY))
    with pytest.raises(ChainBroken):
        c.states()


def test_broker_opens_closes_against_its_open_and_cancels_live_items() -> None:
    tables = MemoryTables()
    broker = SignerBroker(client(tables))
    opened = broker.submit_limit(intent(Intent.SELL_OPEN))
    assert tables.items[0][0]["body"]["action"] == {
        "kind": "open",
        "order": {
            "instrument": "BTC-USD-261218-92000-P",
            "side": "sell",
            "size": "12",
            "price": "0.0155",
        },
    }
    closed = broker.submit_limit(intent(Intent.BUY_CLOSE, price="0.02"))
    action = tables.items[1][0]["body"]["action"]
    assert action["kind"] == "close" and action["parent"] == opened
    assert action["order"]["side"] == "buy"
    tables.sign("accepted", opened)
    tables.sign("filled", opened, fill={"size": "12", "avg_price": "0.0155"})
    broker.cancel_all()
    cancels = [i[0]["body"]["action"] for i in tables.items[2:]]
    assert cancels == [{"kind": "cancel", "parent": closed}]


def test_broker_refuses_a_close_without_a_known_open() -> None:
    broker = SignerBroker(client(MemoryTables()))
    with pytest.raises(RuntimeError, match="no open item"):
        broker.submit_limit(intent(Intent.BUY_CLOSE))


def test_broker_counts_unfilled_sell_contracts_still_working() -> None:
    tables = MemoryTables()
    broker = SignerBroker(client(tables))
    opened = broker.submit_limit(intent(Intent.SELL_OPEN))
    assert broker.working_sell_contracts() == Decimal(12)
    tables.sign("accepted", opened)
    tables.sign("working", opened, fill={"size": "5", "avg_price": "0.0155"})
    broker.refresh()
    assert broker.working_sell_contracts() == Decimal(7)
    sent = broker.order(opened)
    assert sent is not None and (sent.instrument, sent.side) == ("BTC-USD-261218-92000-P", "sell")
    tables.sign("filled", opened, fill={"size": "12", "avg_price": "0.0155"})
    broker.refresh()
    assert broker.working_sell_contracts() == Decimal(0)
