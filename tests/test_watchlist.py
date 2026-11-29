from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal

from arb.core.types import OptionContract, OptionKind
from arb.core.watchlist import watchlist

NOW = datetime(2026, 11, 28, 9, 0, tzinfo=UTC)
D = Decimal


def contract(days: int, strike: int, kind: OptionKind, family: str = "BTC-USD") -> OptionContract:
    expiry = NOW.replace(hour=8) + timedelta(days=days)
    name = f"{family}-{expiry:%y%m%d}-{strike}-{kind.value[0]}.OKX"
    return OptionContract(name, family, kind, D(strike), expiry, D("0.01"), D(1), D(1), D("0.0001"))


def chain(days: int, kinds: tuple[OptionKind, ...] = (OptionKind.PUT, OptionKind.CALL)):
    return [contract(days, k, kind) for kind in kinds for k in range(50000, 71000, 1000)]


def strikes(ids: set[str], kind: str) -> list[int]:
    return sorted(int(i.split("-")[3]) for i in ids if i.endswith(f"-{kind}.OKX"))


def test_keeps_the_strikes_on_each_side_of_the_centre() -> None:
    ids = watchlist(chain(14), "BTC-USD", D("60400"), NOW.date(), 8, 21, 14, 2)
    assert strikes(ids, "P") == [59000, 60000, 61000, 62000]
    assert strikes(ids, "C") == [59000, 60000, 61000, 62000]


def test_a_strike_exactly_at_the_centre_counts_as_below() -> None:
    ids = watchlist(chain(14, (OptionKind.PUT,)), "BTC-USD", D("60000"), NOW.date(), 8, 21, 14, 1)
    assert strikes(ids, "P") == [60000, 61000]


def test_only_the_expiry_the_decision_would_trade_is_watched() -> None:
    contracts = chain(3) + chain(8) + chain(13) + chain(20) + chain(30)
    ids = watchlist(contracts, "BTC-USD", D("60400"), NOW.date(), 8, 21, 14, 1)
    assert {i.split("-")[2] for i in ids} == {f"{NOW + timedelta(days=13):%y%m%d}"}
    assert len(ids) == 4


def test_nothing_in_range_leaves_only_what_is_held() -> None:
    assert watchlist(chain(3), "BTC-USD", D("60400"), NOW.date(), 8, 21, 14, 1, ["X"]) == {"X"}


def test_other_families_are_ignored_and_held_contracts_always_kept() -> None:
    contracts = [*chain(14), contract(14, 60000, OptionKind.PUT, "ETH-USD")]
    held = "BTC-USD-261204-70000-C.OKX"
    ids = watchlist(contracts, "BTC-USD", D("60400"), NOW.date(), 8, 21, 14, 1, [held])
    assert held in ids
    assert not any(i.startswith("ETH") for i in ids)


def test_the_edge_of_the_chain_gives_what_exists() -> None:
    ids = watchlist(chain(14, (OptionKind.CALL,)), "BTC-USD", D("49000"), NOW.date(), 8, 21, 14, 3)
    assert strikes(ids, "C") == [50000, 51000, 52000]
