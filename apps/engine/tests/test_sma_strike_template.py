"""The option seller's template: the bundle the console offers, its rule and its chaser.

Its bundle carries all its code (`templates/sma_strike`); how it runs in a hosted node is in
`tests/test_hosted_seller.py`. Here: that what the console offers is that code, that it
decides each day as the built-in seller does (`arb.core.decision`), and how its chaser
treats an order that waits for a human's approval.
"""

from __future__ import annotations

import json
import sys
from dataclasses import replace
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from arb.core import types as core
from arb.core.decision import decide as built_in_decide
from tests.fakes import CHASER, STRATEGY, D, contract, flat_history, quote, utc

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


def _quote(q: core.OptionQuote) -> rule.OptionQuote:
    return rule.OptionQuote(_contract(q.contract), q.bid, q.ask, q.delta, q.mark)


def _decided(d: Any) -> tuple[str, str, str | None, Decimal]:
    held = d.contract.instrument_id if d.contract else None
    return str(d.action.value), d.reason, held, d.contracts


NEAR = contract(utc(2026, 11, 9), 95000, core.OptionKind.PUT)
FAR = contract(utc(2026, 11, 13), 95000, core.OptionKind.PUT)
CALL = contract(utc(2026, 11, 9), 105000, core.OptionKind.CALL)
AT_THE_MONEY = contract(utc(2026, 11, 9), 100000, core.OptionKind.PUT)
QUOTES = [
    quote(NEAR, "-0.2"),
    quote(FAR, "-0.15"),
    quote(CALL, "0.2"),
    quote(AT_THE_MONEY, "-0.5"),
    quote(contract(utc(2026, 11, 9), 90000, core.OptionKind.PUT), "-0.1", "0.002", "0.004"),
]


@pytest.mark.parametrize(
    ("history", "position", "quotes", "equity"),
    [
        # Above its average: the put struck nearest it, out of the money, is sold.
        (flat_history(TODAY, "95000", last="101000"), None, QUOTES, "0.05"),
        # Below: a call.
        (flat_history(TODAY, "104000", last="99000"), None, QUOTES, "0.05"),
        # Too little equity for one contract, a spread too wide, no expiry in range.
        (flat_history(TODAY, "95000", last="101000"), None, QUOTES, "0.001"),
        (
            flat_history(TODAY, "95000", last="101000"),
            None,
            [quote(NEAR, "-0.2", "0.001", "0.02")],
            "0.05",
        ),
        (flat_history(TODAY, "95000", last="101000"), None, [quote(FAR, "-0.2")], "0.05"),
        # A gap in the index's history.
        (flat_history(TODAY, "95000", last="101000")[:-1], None, QUOTES, "0.05"),
        # Holding: kept while out of the money, bought back once spot crosses its strike,
        # left to settle on its expiry day.
        (flat_history(TODAY, "95000", last="101000"), core.Position(NEAR, D(-5)), QUOTES, "0"),
        (flat_history(TODAY, "95000", last="94000"), core.Position(NEAR, D(-5)), QUOTES, "0"),
        (
            flat_history(TODAY, "95000", last="101000"),
            core.Position(replace(NEAR, expiry=T0), D(-5)),
            QUOTES,
            "0",
        ),
    ],
)
def test_the_template_decides_its_day_as_the_built_in_seller_does(
    history: list[core.DailyPrice],
    position: core.Position | None,
    quotes: list[core.OptionQuote],
    equity: str,
) -> None:
    params = STRATEGY
    held = None
    if position is not None:
        held = rule.Position(_contract(position.contract), position.contracts)
    built_in = built_in_decide(TODAY, history, position, quotes, D(equity), params)
    template = rule.decide(
        TODAY,
        [rule.DailyPrice(p.day, p.price) for p in history],
        held,
        [_quote(q) for q in quotes],
        D(equity),
        rule.Params(
            params.ma_window,
            params.min_days,
            params.max_days,
            params.target_days,
            params.leverage,
            params.max_spread_ratio,
        ),
    )
    assert _decided(template) == _decided(built_in)


BID, ASK, MARK = D("0.0100"), D("0.0120"), D("0.0110")


def at(seconds: int) -> Any:
    return T0 + timedelta(seconds=seconds)


def only(actions: list[Any], kind: type) -> Any:
    hits = [a for a in actions if isinstance(a, kind)]
    assert len(hits) == 1, actions
    return hits[0]


def test_an_order_waiting_for_approval_neither_steps_nor_spends_the_opens_patience() -> None:
    params = bundle_chaser.ChaserParams(
        CHASER.step_secs,
        CHASER.open_timeout_secs,
        CHASER.step_spread_fraction,
        CHASER.close_cap_mark_ratio,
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
