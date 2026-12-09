from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.core.types import Intent, OptionContract, OptionKind, OrderIntent
from arb.items.broker import SignerBroker
from arb.items.client import DuplicateRequest, ItemClient, decimal_text, timestamp
from arb.items.codec import ChainBroken, seal, verify
from arb.items.contracts import validator
from tests.fakes import RECEIPT_KEY
from tests.fakes import MemoryItemTables as MemoryTables

STRATEGY_KEY = Ed25519PrivateKey.generate()
NOW = datetime(2026, 12, 8, 9, 0, 0, 123456, tzinfo=UTC)


def client(tables: MemoryTables) -> ItemClient:
    return ItemClient(
        tables,
        "SmaStrike-001",
        STRATEGY_KEY,
        RECEIPT_KEY.public_key(),
        "preview",
        "sma",
        slot="main-trade",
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
    first = c.submit({"kind": "cancel", "parent": "a" * 64}, "cancel-0001")
    second = c.submit({"kind": "cancel", "parent": "b" * 64}, "cancel-0002")
    (a, _, n0), (b, _, n1) = tables.items
    assert (n0, n1) == (0, 1)
    assert a["id"] == first and b["id"] == second
    assert verify(a, STRATEGY_KEY.public_key())
    assert a["body"]["expires_at"] == "2026-12-08T09:15:00Z"
    assert client(tables).submit({"kind": "cancel", "parent": "c" * 64}, "cancel-0003")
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
    item = c.submit({"kind": "cancel", "parent": "a" * 64}, "cancel-0001")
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
    item = c.submit({"kind": "cancel", "parent": "a" * 64}, "cancel-0001")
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


def client_v2(tables: MemoryTables) -> ItemClient:
    """A strategy registered by a manifest: its items are version 2 and name a trade slot."""
    return ItemClient(
        tables,
        "Agent-001",
        STRATEGY_KEY,
        RECEIPT_KEY.public_key(),
        "preview",
        "agent",
        now=lambda: NOW,
        slot="main-trade",
    )


def test_a_version_2_item_carries_its_request_id_and_is_found_by_it() -> None:
    tables = MemoryTables()
    c = client_v2(tables)
    item = c.submit({"kind": "cancel", "parent": "a" * 64}, "cancel-0001")
    [(stored, _, _)] = tables.items
    assert not list(validator("item.v2").iter_errors(stored))
    assert (stored["body"]["request_id"], stored["body"]["slot"]) == ("cancel-0001", "main-trade")
    # Any later process of the strategy finds it; another strategy's client does not.
    found = client_v2(tables).find("cancel-0001")
    assert found is not None and (found.id, found.action["kind"]) == (item, "cancel")
    assert client_v2(tables).find("cancel-0002") is None
    assert client(tables).find("cancel-0001") is None


def test_the_item_store_takes_one_item_per_request_id_and_the_nonce_is_not_spent() -> None:
    tables = MemoryTables()
    c = client_v2(tables)
    c.submit({"kind": "cancel", "parent": "a" * 64}, "cancel-0001")
    with pytest.raises(DuplicateRequest):
        c.submit({"kind": "cancel", "parent": "b" * 64}, "cancel-0001")
    c.submit({"kind": "cancel", "parent": "b" * 64}, "cancel-0002")
    assert [(i["body"]["request_id"], n) for i, _, n in tables.items] == [
        ("cancel-0001", 0),
        ("cancel-0002", 1),
    ]


def test_each_cancel_of_a_built_in_strategy_is_an_item_under_a_request_id_of_its_own() -> None:
    tables = MemoryTables()
    broker = SignerBroker(client_v2(tables))
    first = intent(Intent.SELL_OPEN)
    opened = broker.submit_limit(first)
    # The same intent sent again is the same request: the item store has it already.
    with pytest.raises(DuplicateRequest):
        broker.submit_limit(first)
    broker.cancel(opened)
    broker.cancel(opened)
    ids = [i["body"]["request_id"] for i, _, _ in tables.items]
    assert ids[0] == first.request_id and len(set(ids)) == 3
    assert all(not list(validator("item.v2").iter_errors(i)) for i, _, _ in tables.items)


def decision(tables: MemoryTables, status: str, **about: str) -> None:
    """A receipt the signer writes about a registration or a trade key request."""
    prev = tables.receipt_rows[-1]["id"]
    body = {
        "version": 1,
        "type": "receipt",
        "seq": len(tables.receipt_rows),
        "prev": prev,
        "ts": "2026-12-08T09:00:00Z",
        "status": status,
        "strategy": "SmaStrike-001",
        **about,
    }
    tables.receipt_rows.append(seal(body, RECEIPT_KEY))


def test_decisions_about_registrations_and_keys_verify_in_the_chain_and_move_no_item() -> None:
    tables = MemoryTables()
    c = client(tables)
    item = c.submit({"kind": "cancel", "parent": "a" * 64}, "cancel-0001")
    tables.sign("accepted", item)
    decision(tables, "held", registration="5e" * 32, hold_ends="2026-12-08T09:00:10Z")
    decision(tables, "applied", registration="5e" * 32, detail="SmaStrike-001 is live on sma")
    decision(
        tables, "held", key_request="7c" * 32, slot="main-trade", hold_ends="2026-12-08T09:00:10Z"
    )
    decision(tables, "refused", key_request="7c" * 32, slot="main-trade", detail="expired")
    tables.sign("filled", item, fill={"size": "12", "avg_price": "0.0155"})
    for receipt in tables.receipt_rows:
        validator("receipt").validate(receipt)
    states = c.states()
    assert list(states) == [item]
    assert states[item].statuses == ["accepted", "filled"]
    assert tables.head is not None and tables.head.seq == 5
    # A decision rewritten after the fact breaks the chain like any other receipt.
    tables.receipt_rows[3] = seal(
        {**tables.receipt_rows[3]["body"], "status": "undone"}, RECEIPT_KEY
    )
    with pytest.raises(ChainBroken):
        c.states()
