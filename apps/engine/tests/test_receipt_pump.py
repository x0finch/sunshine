from __future__ import annotations

from decimal import Decimal

from arb.items.client import ItemState
from arb.items.pump import Fill, ReceiptPump


class Recorder:
    def __init__(self) -> None:
        self.events: list[object] = []

    def filled(self, fill: Fill) -> None:
        self.events.append(fill)

    def canceled(self, order_id: str) -> None:
        self.events.append(("canceled", order_id))

    def rejected(self, order_id: str, reason: str) -> None:
        self.events.append(("rejected", order_id, reason))


def test_reports_each_partial_fill_once_at_its_own_price() -> None:
    pump, rec = ReceiptPump(), Recorder()
    pump.watch("a")
    pump.poll({"a": ItemState("working", "4", "0.01")}, rec)
    pump.poll({"a": ItemState("working", "4", "0.01")}, rec)
    pump.poll({"a": ItemState("filled", "10", "0.016")}, rec)
    assert rec.events == [
        Fill("a", Decimal(4), Decimal("0.01")),
        Fill("a", Decimal(6), Decimal("0.02")),
    ]
    pump.poll({"a": ItemState("filled", "10", "0.016")}, rec)
    assert len(rec.events) == 2


def test_reports_a_cancel_after_its_partial_fill() -> None:
    pump, rec = ReceiptPump(), Recorder()
    pump.watch("a")
    pump.poll({"a": ItemState("canceled", "2", "0.02")}, rec)
    assert rec.events == [Fill("a", Decimal(2), Decimal("0.02")), ("canceled", "a")]


def test_reports_refusals_with_their_reason() -> None:
    pump, rec = ReceiptPump(), Recorder()
    for o in ("r", "e", "v"):
        pump.watch(o)
    pump.poll(
        {
            "r": ItemState("rejected", detail="price outside band"),
            "e": ItemState("expired"),
            "v": ItemState("voided", detail="chain broke"),
        },
        rec,
    )
    assert rec.events == [
        ("rejected", "r", "price outside band"),
        ("rejected", "e", "expired"),
        ("rejected", "v", "chain broke"),
    ]


def test_waits_quietly_while_the_signer_has_said_nothing() -> None:
    pump, rec = ReceiptPump(), Recorder()
    pump.watch("a")
    pump.poll({}, rec)
    pump.poll({"a": ItemState("accepted")}, rec)
    pump.poll({"a": ItemState("sent")}, rec)
    assert rec.events == []
