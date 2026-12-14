"""The engine and the strategy processes group a receipt's status as contracts/receipt_statuses.json
does: what ends an item, what is at the venue, and what ended without reaching it."""

from __future__ import annotations

import json
import pathlib

import pytest

from arb.items import client
from sunshine import exec_client

CONTRACT = pathlib.Path(__file__).parents[3] / "contracts" / "receipt_statuses.json"
ORDERS = [s for s in json.loads(CONTRACT.read_text())["statuses"] if s["of"] == "order"]


def _where(flag: str) -> frozenset[str]:
    return frozenset(s["id"] for s in ORDERS if s[flag])


@pytest.mark.parametrize(
    ("ours", "flag"),
    [
        (client.FINAL, "final"),
        (client.AT_VENUE, "at_venue"),
        (client.NEVER_PLACED, "never_placed"),
        (exec_client.AT_VENUE, "at_venue"),
        (exec_client.NEVER_PLACED, "never_placed"),
    ],
)
def test_each_grouping_is_the_contracts(ours: frozenset[str], flag: str) -> None:
    assert ours == _where(flag)


def test_a_strategy_process_ends_its_order_on_every_final_status_and_no_other() -> None:
    assert frozenset(exec_client.ENDS) == _where("final")
