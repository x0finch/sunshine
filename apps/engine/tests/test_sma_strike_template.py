"""The option seller's template: the bundle the console offers, its rule and its chaser.

Its bundle carries all its code (`templates/sma_strike`); how it runs in a hosted node is in
`tests/test_hosted_seller.py`. Here: that what the console offers is that code, that it
and how its chaser treats an order that waits for a human's approval.
"""

from __future__ import annotations

import json
import sys
from datetime import timedelta
from pathlib import Path
from typing import Any

from arb import orders as core
from tests.fakes import D, contract, utc

SOURCE = Path(__file__).resolve().parents[1] / "templates" / "sma_strike"
TEMPLATE = Path(__file__).resolve().parents[3] / "contracts" / "templates" / "sma_strike.json"
# The bundle's modules import each other by their file names, as in a hosted node.
sys.path.append(str(SOURCE))

import chaser as bundle_chaser  # noqa: E402
import rule  # noqa: E402

T0 = utc(2026, 11, 2)
TODAY = T0.date()


def test_the_template_the_console_offers_is_the_code_kept_here() -> None:
    files = sorted([*SOURCE.glob("*.py"), SOURCE / "settings.json"])
    shipped = json.loads(TEMPLATE.read_text())["files"]
    assert shipped == {f.name: f.read_text() for f in files}, (
        "run scripts/make_templates.py after changing the template's files"
    )


def _contract(c: core.OptionContract) -> rule.OptionContract:
    return rule.OptionContract(
        c.instrument_id,
        rule.OptionKind(c.kind.value),
        c.strike,
        c.expiry,
        c.multiplier,
        c.lot_size,
        c.min_quantity,
        c.price_tick,
    )


BID, ASK, MARK = D("0.0100"), D("0.0120"), D("0.0110")


def at(seconds: int) -> Any:
    return T0 + timedelta(seconds=seconds)


def only(actions: list[Any], kind: type) -> Any:
    hits = [a for a in actions if isinstance(a, kind)]
    assert len(hits) == 1, actions
    return hits[0]


def test_an_order_waiting_for_approval_neither_steps_nor_spends_the_opens_patience() -> None:
    params = bundle_chaser.ChaserParams(
        step_secs=20,
        open_timeout_secs=300,
        step_spread_fraction=D("0.25"),
        close_cap_mark_ratio=D("1.5"),
    )
    put = _contract(contract(utc(2026, 11, 6), 92000, core.OptionKind.PUT))
    chaser = bundle_chaser.Chaser(bundle_chaser.Intent.SELL_OPEN, put, D(10), params, T0)
    Submit, Cancel, Alert = bundle_chaser.Submit, bundle_chaser.Cancel, bundle_chaser.Alert
    first = only(chaser.on_tick(at(0), BID, ASK, MARK), Submit)
    chaser.on_submitted("o1")
    # Approved after twenty minutes, longer than every step and the open's timeout.
    assert chaser.on_tick(at(1200), BID, ASK, MARK) == []
    chaser.on_placed("o1", at(1200))
    assert chaser.on_tick(at(1219), BID, ASK, MARK) == []
    # The first step comes twenty seconds after it reached the venue; the new price waits too.
    moved = only(chaser.on_tick(at(1220), BID, ASK, MARK), Cancel)
    chaser.on_canceled(moved.order_id, at(1220))
    second = only(chaser.on_tick(at(1220), BID, ASK, MARK), Submit)
    assert second.price < first.price
    chaser.on_submitted("o2")
    assert chaser.on_tick(at(1800), BID, ASK, MARK) == []
    chaser.on_placed("o2", at(1800))
    third = only(chaser.on_tick(at(1820), BID, ASK, MARK), Cancel)
    assert third.order_id == "o2"
    # Its patience counts venue time only: the timeout comes 300 s of it after the start.
    chaser.on_canceled("o2", at(1820))
    chaser.on_tick(at(1820), BID, ASK, MARK)
    chaser.on_submitted("o3")
    chaser.on_placed("o3", at(1820))
    assert not [a for a in chaser.on_tick(at(1980), BID, ASK, MARK) if isinstance(a, Alert)]
    assert [a for a in chaser.on_tick(at(2081), BID, ASK, MARK) if isinstance(a, Alert)]
