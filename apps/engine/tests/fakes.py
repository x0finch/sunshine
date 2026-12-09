from __future__ import annotations

import copy
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.core.chaser import ChaserParams
from arb.core.decision import StrategyParams
from arb.core.ports import DecisionRecord, FillRecord, TradingState
from arb.core.types import (
    DailyPrice,
    OptionContract,
    OptionKind,
    OptionQuote,
    OrderIntent,
    Position,
)
from arb.hosted.journal import DECISIONS, SETTLED, Event, Recorded
from arb.items.codec import GENESIS, ChainHead, seal
from arb.risk.limits import RiskLimits

D = Decimal
FAMILY = "BTC-USD"


def utc(y: int, m: int, d: int, hh: int = 8, mm: int = 0, ss: int = 0) -> datetime:
    return datetime(y, m, d, hh, mm, ss, tzinfo=UTC)


def contract(
    expiry: datetime,
    strike: int,
    kind: OptionKind,
    family: str = FAMILY,
    multiplier: str = "0.01",
    lot: str = "1",
    min_qty: str = "1",
    tick: str = "0.0001",
) -> OptionContract:
    return OptionContract(
        instrument_id=f"{family}-{expiry:%y%m%d}-{strike}-{kind.value}.OKX",
        family=family,
        kind=kind,
        strike=D(strike),
        expiry=expiry,
        multiplier=D(multiplier),
        lot_size=D(lot),
        min_quantity=D(min_qty),
        price_tick=D(tick),
    )


def quote(
    c: OptionContract,
    delta: str,
    bid: str = "0.0100",
    ask: str = "0.0110",
    ts: datetime | None = None,
    mark: str | None = None,
) -> OptionQuote:
    when = ts or utc(2026, 11, 2)
    b, a = D(bid), D(ask)
    return OptionQuote(c, b, a, D(delta), D(mark) if mark else (b + a) / 2, when, when)


def flat_history(today: date, price: str = "100000", last: str | None = None) -> list[DailyPrice]:
    rows = [DailyPrice(today - timedelta(days=i), D(price)) for i in range(30)]
    if last is not None:
        rows[0] = DailyPrice(today, D(last))
    return rows


STRATEGY = StrategyParams(
    ma_window=30,
    min_days=4,
    max_days=14,
    target_days=7,
    leverage=D("1.0"),
    max_spread_ratio=D("0.25"),
)

CHASER = ChaserParams(
    step_secs=20,
    open_timeout_secs=300,
    step_spread_fraction=D("0.25"),
    close_cap_mark_ratio=D("1.5"),
)

LIMITS = RiskLimits(
    venue="OKX",
    allowed_families=(FAMILY,),
    max_leverage=D("1.0"),
    max_open_cycles_per_day=1,
    max_orders_per_day=40,
    max_data_age_secs=60,
    max_sell_discount_to_mark=D("0.20"),
    max_buy_premium_to_mark=D("0.50"),
    margin_ratio_alert=D("5"),
    margin_ratio_halt=D("3"),
    max_daily_loss_ratio=D("0.08"),
    emergency_close_loss_ratio=D("0.15"),
)


@dataclass
class FakeWorld:
    """One object standing in for the venue: market view, risk view and broker."""

    now: datetime
    history_rows: list[DailyPrice] = field(default_factory=list)
    chain: dict[str, OptionQuote] = field(default_factory=dict)
    held: list[Position] = field(default_factory=list)
    equity_value: Decimal | None = Decimal(1)
    margin: Decimal | None = Decimal(10)
    index_time: datetime | None = None
    floating: Decimal | None = None
    submitted: list[tuple[str, OrderIntent]] = field(default_factory=list)
    canceled: list[str] = field(default_factory=list)
    repriced: list[tuple[str, str, OrderIntent]] = field(default_factory=list)
    cancel_all_calls: int = 0
    state: TradingState = TradingState.ACTIVE

    def add(self, *quotes: OptionQuote) -> None:
        for q in quotes:
            self.chain[q.contract.instrument_id] = q

    def touch(self, now: datetime) -> None:
        """Advance time and keep every feed fresh."""
        self.now = now
        self.index_time = now
        for key, q in self.chain.items():
            self.chain[key] = OptionQuote(q.contract, q.bid, q.ask, q.delta, q.mark, now, now)

    def history(self) -> list[DailyPrice]:
        return self.history_rows

    def position(self) -> Position | None:
        live = [p for p in self.held if p.contracts != 0]
        return live[0] if live else None

    def quotes(self) -> list[OptionQuote]:
        return list(self.chain.values())

    def quote(self, instrument_id: str) -> OptionQuote | None:
        return self.chain.get(instrument_id)

    def equity(self) -> Decimal | None:
        return self.equity_value

    def contract(self, instrument_id: str) -> OptionContract | None:
        q = self.chain.get(instrument_id)
        return q.contract if q else None

    def positions(self) -> list[Position]:
        return self.held

    def working_sell_contracts(self) -> Decimal:
        return D(0)

    def index_ts(self) -> datetime | None:
        return self.index_time

    def margin_ratio(self) -> Decimal | None:
        return self.margin

    def unrealized_pnl(self) -> Decimal | None:
        return self.floating

    def submit_limit(self, intent: OrderIntent) -> str:
        order_id = f"O-{len(self.submitted) + 1}"
        self.submitted.append((order_id, intent))
        return order_id

    def reprice(self, order_id: str, intent: OrderIntent) -> str:
        new_id = f"R-{len(self.repriced) + 1}"
        self.repriced.append((order_id, new_id, intent))
        return new_id

    def cancel(self, order_id: str) -> None:
        self.canceled.append(order_id)

    def cancel_all(self) -> None:
        self.cancel_all_calls += 1

    def set_trading_state(self, state: TradingState) -> None:
        self.state = state

    def fill(self, c: OptionContract, signed_contracts: Decimal) -> None:
        current = next((p for p in self.held if p.contract == c), None)
        total = (current.contracts if current else D(0)) + signed_contracts
        self.held = [p for p in self.held if p.contract != c]
        if total != 0:
            self.held.append(Position(c, total))


@dataclass
class RecordingEvents:
    alerts: list[str] = field(default_factory=list)
    decisions: list[DecisionRecord] = field(default_factory=list)
    rejects: list[tuple[str, str]] = field(default_factory=list)
    states: list[tuple[TradingState, TradingState, str]] = field(default_factory=list)
    orders: list[tuple[str, bool]] = field(default_factory=list)
    fills: list[FillRecord] = field(default_factory=list)

    def decision(
        self, record: DecisionRecord, position: Position | None, equity: Decimal | None
    ) -> None:
        self.decisions.append(record)

    def fill(self, fill: FillRecord) -> None:
        self.fills.append(fill)

    def alert(self, message: str) -> None:
        self.alerts.append(message)

    def risk_reject(self, rule: str, intent: OrderIntent, detail: str) -> None:
        self.rejects.append((rule, detail))

    def state_change(self, old: TradingState, new: TradingState, reason: str) -> None:
        self.states.append((old, new, reason))

    def order_submitted(self, intent: OrderIntent, order_id: str, dry_run: bool) -> None:
        self.orders.append((order_id, dry_run))


class MemoryJournal:
    """The main database's order_requests and order_events, kept across desk restarts."""

    def __init__(self) -> None:
        self.requests: dict[tuple[str, str], tuple[dict[str, Any], str, str | None]] = {}
        self.events: dict[tuple[str, str], list[Event]] = {}
        self.broken = False

    def _check(self) -> None:
        if self.broken:
            raise ConnectionError("main database is down")

    def add(
        self, strategy: str, request: Mapping[str, Any], source: str, agent: str | None = None
    ) -> None:
        self._check()
        key = (strategy, request["request_id"])
        self.requests.setdefault(key, (copy.deepcopy(dict(request)), source, agent))

    def get(self, strategy: str, request_id: str) -> Recorded | None:
        self._check()
        found = self.requests.get((strategy, request_id))
        if found is None:
            return None
        events = list(self.events.get((strategy, request_id), []))
        return Recorded(request_id, copy.deepcopy(found[0]), found[1], events)

    def append(self, strategy: str, request_id: str, event: Event) -> None:
        self._check()
        assert (strategy, request_id) in self.requests
        self.events.setdefault((strategy, request_id), []).append(event)

    def waiting(self, strategy: str, source: str) -> list[Recorded]:
        self._check()
        return [
            Recorded(rid, copy.deepcopy(body), src)
            for (sid, rid), (body, src, _) in self.requests.items()
            if sid == strategy and src == source and not self.events.get((sid, rid))
        ]

    def interrupted(self, strategy: str) -> list[Recorded]:
        self._check()
        found = [self.get(sid, rid) for sid, rid in self.requests if sid == strategy]
        return [
            r
            for r in found
            if r is not None and r.placing() and not any(e.status in DECISIONS for e in r.events)
        ]

    def unsettled(self, strategy: str) -> list[Recorded]:
        out = []
        for sid, rid in self.requests:
            r = self.get(sid, rid)
            if sid != strategy or r is None:
                continue
            decided = r.decision()
            if (
                decided is None
                or decided.status != "submitted"
                or decided.order_id
                in (
                    None,
                    "DRY-RUN",
                )
            ):
                continue
            if any(e.status in SETTLED - {"refused"} for e in r.events):
                continue
            out.append(r)
        return out

    def recent(self, strategy: str, limit: int) -> list[Recorded]:
        found = [self.get(sid, rid) for sid, rid in self.requests if sid == strategy]
        return [r for r in reversed(found) if r is not None][:limit]

    def reprices(self, strategy: str, parent: str) -> list[Recorded]:
        out = []
        for sid, rid in self.requests:
            r = self.get(sid, rid)
            if sid == strategy and r is not None:
                action = r.body["action"]
                if action["kind"] == "reprice" and action["parent"] == parent:
                    out.append(r)
        return out


RECEIPT_KEY = Ed25519PrivateKey.generate()


class Crash(BaseException):
    """The process dies here: nothing after this line of the code under test runs."""


class MemoryItemTables:
    """The item store as the engine's account sees it, kept across process restarts."""

    def __init__(self) -> None:
        self.items: list[tuple[dict[str, Any], str, int]] = []
        self.receipt_rows: list[dict[str, Any]] = []
        self.head: ChainHead | None = None
        # "before_write" or "after_write": the process dies at that point of the next insert.
        self.crash: str | None = None
        # The next insert is stored, but the connection drops before the engine hears so.
        self.lose_reply = False
        self.down = False

    def _check(self) -> None:
        if self.down:
            raise ConnectionError("item store is down")

    def max_nonce(self, strategy: str) -> int | None:
        nonces = [n for _, s, n in self.items if s == strategy]
        return max(nonces) if nonces else None

    def insert_item(self, sealed: Any, strategy: str, nonce: int) -> None:
        self._check()
        if self.crash == "before_write":
            raise Crash
        self.items.append((dict(sealed), strategy, nonce))
        if self.crash == "after_write":
            raise Crash
        if self.lose_reply:
            self.lose_reply = False
            raise ConnectionError("connection lost")

    def item(self, item_id: str) -> dict[str, Any] | None:
        self._check()
        return next((dict(i) for i, _, _ in self.items if i["id"] == item_id), None)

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


class NoItems:
    """For a desk whose router sends orders straight to the fake venue: no item is written."""

    def before_write(self, hook: Any) -> None:
        pass

    def written(self, item_id: str) -> dict[str, Any] | None:
        return None
