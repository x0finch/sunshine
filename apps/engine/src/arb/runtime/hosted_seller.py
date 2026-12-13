"""The built-in option seller as a hosted strategy: the same daily cycle, in a confined node.

What it decides is the built-in strategy's own (`arb.core`: signal, expiry and strike
selection, sizing, the daily cycle, the chaser's pricing). Everything else is the warden's,
as for any hosted strategy: its orders leave through the node's only execution client to
the warden's gate and `OrderRouter`; the risk monitor, forced close, reconciliation, alerts
and the operator's pause, close and halt act there.

What it reads: the account the warden reports to the node; daily index prices, the option
chain and the book of the contract being worked from the venue's public REST endpoints,
through the node's egress proxy. It remembers in its warden's `state` which day was decided
and the positions it holds (its book), and decides from its own book. On every start, on
every resume after a halt and before each decision, it sets its book to the family's short
options the venue holds (it only sells to open), from a read the warden confirms: that is
how it inherits a position opened before it ran, and how fills it did not see (while it was
down, or the warden's forced close) reach its book. Until such a read, and while its memory
cannot be read, it does not decide; why is said in the chat once, then every 15 minutes. Its
decisions and its own alerts reach the human through `notify`.

Each of its orders may wait for a human's approval before it reaches the venue. The chaser
steps, and spends its patience, only while the order is at the venue: the seller reads that
from its warden's receipts (the `recent` call; no framework event says it here, since the
node's OrderAccepted and OrderUpdated mean the warden took the order or its new price). A
reprice is the chaser's cancel and resubmit folded into one `modify_order`, so the warden
sees a reprice of the same open, in the same cycle. An open the human does not approve
(undone, or expired unapproved) ends the day: no other open is sent that day.

A hosted bundle uses it with one file, for example `strategy.py`:

    from arb.runtime.hosted_seller import HostedSeller as SmaStrike
    from arb.runtime.hosted_seller import HostedSellerConfig as SmaStrikeConfig
"""

from __future__ import annotations

import json
import logging
import os
import threading
from dataclasses import asdict, replace
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

from nautilus_trader.common import TimeEvent
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import (
    ClientOrderId,
    Currency,
    InstrumentId,
    OrderSide,
    TimeInForce,
    Venue,
)
from nautilus_trader.trading import Strategy

from arb.config import CONFIG_DIR, load_strategy, parse_time
from arb.core import types as t
from arb.core.cycle import DailyCycle
from arb.core.ports import DecisionRecord
from arb.hosted import facilities
from arb.risk.gate import Rejection
from arb.risk.router import Routed
from arb.runtime.okx_rest import OkxRest
from arb.runtime.poller import VenuePoller

log = logging.getLogger(__name__)

CLOCK_TIMER = "hosted-seller-clock"
POLL_SECS = 5.0
# The whole chain is read only while a decision waits for it, and used while this fresh.
CHAIN_EVERY = timedelta(seconds=30)
CHAIN_MAX_AGE = timedelta(minutes=2)
DECISION_KEY = "decision"
BOOK_KEY = "book"
# A fill seen before the book is read must be in that read: the warden's read of the venue
# is at most a few seconds old, so the book waits this long after the last fill.
SETTLE = timedelta(seconds=10)
# While it waits for a position to go, its book is read from the venue this often.
REREAD_EVERY = timedelta(seconds=30)
# Why it does not decide, said again at the pace of the warden's own reminders.
REMIND_EVERY = timedelta(minutes=15)
# What a receipt says of an item: it reached the venue, or it ended before it did.
PLACED = frozenset({"sent", "working", "filled"})
NOT_PLACED = frozenset({"rejected", "voided", "expired"})


SETTINGS = frozenset({"settings_file", "check_time_utc"})


def _refuse_unknown(names: Any) -> None:
    """An approved setting this class does not read would be ignored without a word: a
    misspelt check time would trade at the file's."""
    unknown = sorted(set(names) - SETTINGS)
    if unknown:
        raise ValueError(f"unknown settings for the option seller: {', '.join(unknown)}")


class HostedSellerConfig(StrategyConfig):
    def __init__(
        self,
        *,
        settings_file: str = "strategy.sma_strike.yaml",
        check_time_utc: str | None = None,
        **other: Any,
    ) -> None:
        _refuse_unknown(other)
        super().__init__()
        self.settings_file = settings_file
        # The settings file's check time, unless the approved settings name another (HH:MM).
        self.check_time_utc = check_time_utc


class Ambiguous(facilities.VenueUnread):
    """More than one position it could own: it cannot tell which is its own."""


class Memory:
    """The day's decision in the warden's `state`: one record, the latest."""

    def get_decision(self, day: date) -> DecisionRecord | None:
        raw = facilities.recall(DECISION_KEY)
        if raw is None:
            return None
        record = _record(json.loads(raw))
        return record if record.day == day else None

    def save_decision(self, record: DecisionRecord) -> None:
        try:
            facilities.remember(DECISION_KEY, json.dumps(asdict(record), default=str))
        except Exception as error:
            # The day may then be decided again after a restart; the position it opened is
            # read from the venue, so that decision holds instead of opening twice.
            log.warning(f"the decision could not be kept: {error}")

    def book(self) -> dict[str, Decimal] | None:
        """The positions this strategy holds, by instrument id; None before it kept any."""
        raw = facilities.recall(BOOK_KEY)
        if raw is None:
            return None
        return {iid: Decimal(contracts) for iid, contracts in json.loads(raw).items()}

    def save_book(self, book: dict[str, Decimal]) -> None:
        """Raises MemoryUnavailable when the book is not kept."""
        facilities.remember(BOOK_KEY, json.dumps({i: str(c) for i, c in sorted(book.items())}))


def _record(raw: dict[str, Any]) -> DecisionRecord:
    def number(key: str) -> Decimal | None:
        value = raw.get(key)
        return None if value is None else Decimal(value)

    return DecisionRecord(
        day=date.fromisoformat(raw["day"]),
        done=bool(raw["done"]),
        action=raw["action"],
        reason=raw["reason"],
        index_price=number("index_price"),
        moving_average=number("moving_average"),
        target=raw.get("target"),
        instrument_id=raw.get("instrument_id"),
        delta=number("delta"),
        contracts=Decimal(raw["contracts"]),
        filled=Decimal(raw["filled"]),
    )


class Notices:
    """What the human hears from this strategy's code, marked as such by the warden."""

    def alert(self, message: str) -> None:
        self._send(message)

    def decision(
        self, record: DecisionRecord, position: t.Position | None, equity: Decimal | None
    ) -> None:
        held = (
            f"; holding {position.contracts} {position.contract.instrument_id}" if position else ""
        )
        what = f" {record.contracts} {record.instrument_id}" if record.instrument_id else ""
        self._send(f"{record.day} {record.action}{what}: {record.reason}{held}")

    @staticmethod
    def _send(text: str) -> None:
        try:
            facilities.notify(text[: facilities.MAX_TEXT])
        except Exception as error:
            log.warning(f"notice not sent: {error}")


class HostedSeller(Strategy):
    def __init__(self, config: HostedSellerConfig) -> None:
        # The framework, refused by the config class, makes it without arguments and sets
        # each setting on it as an attribute; refused here, the strategy is not added.
        _refuse_unknown(vars(config))
        super().__init__(config)
        settings = load_strategy(CONFIG_DIR / config.settings_file)
        if config.check_time_utc is not None:
            settings = replace(settings, check_time=parse_time(config.check_time_utc))
        self._settings = settings
        self._venue = Venue(self._settings.venue)
        self._currency = Currency.from_str(self._settings.family.split("-")[0])
        self._memory = Memory()
        self._fresh_run()

    def _fresh_run(self) -> None:
        """What one run of the strategy uses, from its start (or resume) to its stop."""
        # Until the orders left working before a restart are cancelled, the cycle waits.
        self._begun = False
        self._cancel_asked: set[ClientOrderId] = set()
        # This strategy's orders not yet at the venue, each with the item whose receipts say
        # when it is (None until the warden has taken it).
        self._waiting: dict[str, str | None] = {}
        # Orders this strategy itself asked the warden to cancel.
        self._own_cancels: set[str] = set()
        self._ended: set[str] = set()
        # A cancel the chaser asked for, held until it is known whether a resubmit follows.
        self._held_cancel: str | None = None
        self._folding: str | None = None
        self._folded = False
        # Orders at the venue whose new price waits: declined, the order there is cancelled.
        self._repricing: set[str] = set()
        check = self._settings.check_time
        self._rest = OkxRest(
            demo=os.environ.get("ARB_ENV", "demo") != "live",
            check_time_ms=(check.hour * 3600 + check.minute * 60) * 1000,
        )
        self._poller = VenuePoller(
            rest=self._rest,
            currency=self._currency.code,
            family=self._settings.family,
            index_symbol=self._settings.index_symbol,
            history_days=self._settings.params.ma_window,
            check_time=check,
            interval_secs=POLL_SECS,
            with_account=False,
            paper_equity=None,
            on_error=Notices().alert,
        )
        # The positions it holds; None until set from the venue at the start of the run.
        self._book: dict[str, Decimal] | None = None
        self._book_read: datetime | None = None
        self._last_fill: datetime | None = None
        self._stuck_said: datetime | None = None
        self._chain: list[t.OptionQuote] = []
        self._chain_at: datetime | None = None
        self._chain_lock = threading.Lock()
        self._reading = threading.Lock()
        self._cycle = DailyCycle(
            params=self._settings.params,
            chaser_params=self._settings.chaser,
            market=self,
            router=self,
            store=self._memory,
            events=Notices(),
            check_time=check,
            catchup=self._settings.catchup,
            placement_reported=True,
            reread=self._reread,
        )

    def _now(self) -> datetime:
        now: datetime = self.clock.utc_now()
        return now

    # -- lifecycle -------------------------------------------------------------------

    def on_start(self) -> None:
        self._poller.start()
        self.clock.set_timer(
            CLOCK_TIMER,
            timedelta(seconds=self._settings.clock_interval_secs),
            callback=self._on_clock,
        )
        self._tick(self._begin)

    def on_stop(self) -> None:
        self._cycle.on_stop()
        self._poller.close()
        self._rest.close()

    def on_resume(self) -> None:
        """After a halt is lifted: a new run, begun as after a restart, on fresh reads.

        Called from the platform's lifecycle timer, while the node's clock is in use: the
        clock timer set at start is left to go on, and a stopped run's ticks do nothing.
        """
        self._fresh_run()
        self._poller.start()
        self._tick(self._begin)

    def _on_clock(self, _event: TimeEvent) -> None:
        if not self.is_running():
            return
        self._tick(self._cycle.on_clock if self._begun else self._begin)

    def _begin(self, now: datetime) -> None:
        """The cycle starts once nothing is left working, as the built-in host starts.

        An open sent before a restart may still wait for a human's approval. The node learns
        it again from its warden, but as an order of no strategy's (it cannot be claimed in
        advance: which contract the day sells is not known at start), and the cycle would
        decide the day again beside it. So every order still working in this node, which
        hosts this strategy alone, is cancelled first; the cycle starts on a later tick, once
        the warden has confirmed each.
        """
        left = self.cache.orders_open(venue=self._venue)
        if left:
            for order in left:
                if order.client_order_id not in self._cancel_asked:
                    self._cancel_asked.add(order.client_order_id)
                    log.warning(f"cancelling {order.client_order_id}, working before a restart")
                    self.cancel_order(order.client_order_id)
            return
        if self._last_fill is not None and now - self._last_fill < SETTLE:
            return
        self._book = self._own_book()
        self._cycle.on_start(now)
        self._begun = True

    def _reread(self, deciding: bool) -> None:
        """Its book again from the venue: always before a decision, and every little while
        as it waits for a position to go. The warden's forced close (立刻平仓, or the
        monitor's) buys back without this strategy's orders, so no fill of its says so."""
        now = self._now()
        if deciding or self._book_read is None or now - self._book_read >= REREAD_EVERY:
            self._book = self._own_book()

    def _own_book(self) -> dict[str, Decimal]:
        """The family's short options the venue holds, kept as its book.

        Raises VenueUnread when the venue's account could not be read whole, and
        MemoryUnavailable when the book cannot be kept: it is then not decided on.
        """
        book = self._venue_book()
        kept = self._memory.book()
        if kept != book:
            self._memory.save_book(book)
            held = ", ".join(f"{c} {i}" for i, c in sorted(book.items())) or "nothing"
            if kept is None:
                Notices().alert(
                    f"first start: holding {held} at the venue, recorded as this strategy's"
                )
            else:
                was = ", ".join(f"{c} {i}" for i, c in sorted(kept.items())) or "nothing"
                Notices().alert(f"the venue holds {held}; its book said {was}; it now holds that")
        self._book_read = self._now()
        self._stuck_said = None
        return book

    def _venue_book(self) -> dict[str, Decimal]:
        """The family's live short options in the warden's read of the venue just now: what
        this strategy trades, since it only sells to open. Anything else is not its own."""
        now = self._now()
        book: dict[str, Decimal] = {}
        for held in facilities.account()["positions"]:
            symbol = _symbol(str(held["instrument"]))
            contracts = Decimal(str(held["contracts"]))
            if not self._is_option(symbol) or contracts >= 0:
                continue
            iid = f"{symbol}.{self._settings.venue}"
            contract = self._contract(iid)
            if contract is None:
                # A position of its kind it cannot judge is not taken as nothing.
                raise facilities.VenueUnread(f"{iid} is held but not loaded")
            if contract.expiry > now:
                book[iid] = contracts
        if len(book) > 1:
            held = ", ".join(f"{c} {i}" for i, c in sorted(book.items()))
            raise Ambiguous(f"the venue holds more than one short of its kind ({held})")
        return book

    def _tick(self, step: Any) -> None:
        # A failed read (its memory, the venue) skips this tick; the next one tries again.
        try:
            self._follow(self._now())
            self._focus()
            step(self._now())
            self._settle(self._now())
        except facilities.MemoryUnavailable as error:
            log.warning(f"memory unavailable, not deciding: {error}")
        except facilities.VenueUnread as error:
            log.warning(f"the venue's positions are not known, not deciding: {error}")
            self._stuck(f"not deciding: {error}")
        except Exception:
            log.exception("tick failed")

    def _stuck(self, why: str) -> None:
        """Said in the chat once, then every REMIND_EVERY while it lasts: never a silent stall."""
        now = self._now()
        if self._stuck_said is None or now - self._stuck_said >= REMIND_EVERY:
            self._stuck_said = now
            Notices().alert(why)

    def _follow(self, now: datetime) -> None:
        """Tells the cycle which of its waiting orders reached the venue, or never will."""
        known = {o: i for o, i in self._waiting.items() if i is not None}
        if not known:
            return
        try:
            items = facilities.items()
        except Exception as error:
            log.warning(f"receipts not read: {error}")
            return
        for order_id, item in known.items():
            view = items.get(item)
            statuses = [str(e.get("status")) for e in (view or {}).get("events", [])]
            if PLACED.intersection(statuses):
                del self._waiting[order_id]
                self._repricing.discard(order_id)
                self._cycle.on_order_placed(order_id, now)
            elif view is not None and statuses[-1] in NOT_PLACED:
                detail = str(view["events"][-1].get("detail") or "")
                self._not_placed(order_id, statuses[-1], detail, now)

    def _not_placed(self, order_id: str, status: str, detail: str, now: datetime) -> None:
        """The order, or its new price, ended before it reached the venue: the day ends.

        Sending it again would ask the human again for what they just declined. What is
        still working (the order a declined reprice would have replaced) is cancelled.
        """
        self._waiting.pop(order_id, None)
        if order_id in self._ended:
            return
        self._ended.add(order_id)
        order = self.cache.order(ClientOrderId(order_id))
        if order_id in self._repricing and order is not None and order.is_open:
            self._own_cancels.add(order_id)
            self.cancel_order(order.client_order_id)
        self._repricing.discard(order_id)
        why = "not approved" if status in ("voided", "expired") else "refused"
        said = f"{why} ({status}{': ' + detail if detail else ''}); no other open today"
        self._cycle.on_order_rejected(order_id, said, now)

    def _settle(self, now: datetime) -> None:
        """A cancel the chaser asked for becomes a new price when it resubmits at once."""
        order_id, self._held_cancel = self._held_cancel, None
        if order_id is None:
            return
        self._folding, self._folded = order_id, False
        try:
            self._cycle.on_order_canceled(order_id, now)
        finally:
            self._folding = None
        if not self._folded:
            order = self.cache.order(ClientOrderId(order_id))
            if order is not None and order.is_open:
                self._own_cancels.add(order_id)
                self.cancel_order(order.client_order_id)

    def _focus(self) -> None:
        held = self.position() if self._book is not None else None
        working = self._cycle.working_contract
        self._poller.set_focus(
            frozenset(
                _symbol(i)
                for i in (held.contract.instrument_id if held else None, working)
                if i is not None
            )
        )

    # -- MarketView --------------------------------------------------------------------

    def history(self) -> list[t.DailyPrice]:
        return self._poller.history()

    def equity(self) -> Decimal | None:
        account = self.portfolio.account(venue=self._venue)
        if account is None:
            return None
        total = account.balance_total(self._currency)
        return None if total is None else total.as_decimal()

    def _live(self, held: list[tuple[str, Decimal]]) -> list[t.Position]:
        now = self._now()
        live = []
        for iid, contracts in held:
            contract = self._contract(iid)
            if contract is None or contract.expiry <= now or contracts == 0:
                continue
            live.append(t.Position(contract, contracts))
        return live

    def _is_option(self, instrument_id: str) -> bool:
        symbol = _symbol(instrument_id)
        return symbol.startswith(f"{self._settings.family}-") and symbol.endswith(("-C", "-P"))

    def position(self) -> t.Position | None:
        """The option it holds, by its own book; an expired one is held no more."""
        if self._book is None:
            raise facilities.VenueUnread("the book is not read yet")
        live = self._live(list(self._book.items()))
        if len(live) > 1:
            raise RuntimeError("more than one option position is open")
        return live[0] if live else None

    def quotes(self) -> list[t.OptionQuote]:
        """The family's chain, read while a decision waits for it; empty until fresh."""
        now = self._now()
        with self._chain_lock:
            at, chain = self._chain_at, self._chain
        if at is None or now - at > CHAIN_EVERY:
            threading.Thread(target=self._read_chain, daemon=True).start()
        if at is None or now - at > CHAIN_MAX_AGE:
            return []
        return [q for q in chain if q.contract.expiry > now]

    def _read_chain(self) -> None:
        # Off the node's thread: the chain takes several requests.
        if not self._reading.acquire(blocking=False):
            return
        try:
            chain = [
                _with_venue(q, self._settings.venue)
                for q in self._rest.option_chain(self._settings.family)
            ]
            with self._chain_lock:
                self._chain, self._chain_at = chain, datetime.now(UTC)
        except Exception as error:
            log.warning(f"option chain not read: {error!r}")
        finally:
            self._reading.release()

    def quote(self, instrument_id: str) -> t.OptionQuote | None:
        contract = self._contract(instrument_id)
        if contract is None:
            return None
        snapshot = self._poller.snapshots().get(_symbol(instrument_id))
        if snapshot is None:
            return None
        return t.OptionQuote(
            contract=contract,
            bid=snapshot.bid,
            ask=snapshot.ask,
            delta=None,
            mark=snapshot.mark,
            ts=snapshot.ts,
        )

    def _contract(self, instrument_id: str) -> t.OptionContract | None:
        """The contract's terms from the venue's definition, as the node loaded it."""
        instrument = self.cache.instrument(InstrumentId.from_str(instrument_id))
        if instrument is None:
            return None
        expiry: datetime = instrument.expiration_utc
        symbol = str(instrument.raw_symbol)
        return t.OptionContract(
            instrument_id=instrument_id,
            family="-".join(symbol.split("-")[:2]),
            kind=t.OptionKind.PUT if symbol.endswith("-P") else t.OptionKind.CALL,
            strike=Decimal(str(instrument.strike_price)),
            expiry=expiry.astimezone(UTC),
            multiplier=Decimal(str(instrument.multiplier)),
            lot_size=Decimal(str(instrument.lot_size or instrument.size_increment)),
            min_quantity=Decimal(str(instrument.min_quantity or instrument.size_increment)),
            price_tick=Decimal(str(instrument.price_increment)),
        )

    # -- orders: through the node's only execution client, to the warden ---------------

    def submit(self, intent: t.OrderIntent, now: datetime) -> Routed | Rejection:
        instrument = self.cache.instrument(InstrumentId.from_str(intent.contract.instrument_id))
        if instrument is None:
            return Rejection("instrument", f"{intent.contract.instrument_id} is not loaded")
        side = OrderSide.SELL if intent.side is t.Side.SELL else OrderSide.BUY
        working = self.cache.order(ClientOrderId(self._folding)) if self._folding else None
        if (
            working is not None
            and working.is_open
            and working.instrument_id == instrument.id
            and working.side == side
        ):
            # The chaser's cancel and resubmit, as one new price for the order at the venue.
            self._folded = True
            self._waiting[self._folding or ""] = None
            self._repricing.add(self._folding or "")
            price = instrument.make_price(float(intent.limit_price))
            self.modify_order(working.client_order_id, price=price)
            return Routed(str(working.client_order_id), False)
        order = self.order_factory.limit(
            instrument_id=instrument.id,
            order_side=side,
            quantity=instrument.make_qty(float(intent.contracts), round_down=True),
            price=instrument.make_price(float(intent.limit_price)),
            time_in_force=TimeInForce.GTC,
        )
        self._waiting[str(order.client_order_id)] = None
        self.submit_order(order)
        # The warden's answer comes back as an order event: accepted, or rejected with why.
        return Routed(str(order.client_order_id), False)

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        order = self.cache.order(ClientOrderId(order_id))
        if order is None or not order.is_open:
            return
        if order_id not in self._waiting and self._held_cancel is None:
            # At the venue: held until the tick ends, in case the chaser resubmits at once.
            self._held_cancel = order_id
            return
        self._own_cancels.add(order_id)
        self.cancel_order(order.client_order_id)

    def cancel_all(self) -> None:
        # Every order working in this node is this strategy's, claimed or learned again.
        for order in self.cache.orders_open(venue=self._venue):
            self._own_cancels.add(str(order.client_order_id))
            self.cancel_order(order.client_order_id)

    # -- order events ------------------------------------------------------------------

    def on_order_accepted(self, event: Any) -> None:
        self._taken(event)

    def on_order_updated(self, event: Any) -> None:
        self._taken(event)

    def _taken(self, event: Any) -> None:
        # The warden took the order, or its new price: its item is what reaches the venue.
        order_id = str(event.client_order_id)
        if order_id in self._waiting and self._waiting[order_id] is None:
            self._waiting[order_id] = str(event.venue_order_id)

    def on_order_filled(self, event: Any) -> None:
        self._waiting.pop(str(event.client_order_id), None)
        self._record_fill(event)
        self._cycle.on_order_filled(
            str(event.client_order_id), Decimal(str(event.last_qty)), self._now()
        )
        self._settle(self._now())

    def _record_fill(self, event: Any) -> None:
        """The fill in its book: a sell adds to the short, a buy takes from it."""
        if self._book is None:
            # Before the book is read: the venue read it is set from waits for this fill.
            self._last_fill = self._now()
            return
        iid = str(event.instrument_id)
        qty = Decimal(str(event.last_qty))
        held = self._book.get(iid, Decimal(0)) + (
            -qty if event.order_side == OrderSide.SELL else qty
        )
        if held == 0:
            self._book.pop(iid, None)
        else:
            self._book[iid] = held
        try:
            self._memory.save_book(self._book)
        except Exception as error:
            Notices().alert(f"the book could not be kept after a fill: {error}")

    def on_order_canceled(self, event: Any) -> None:
        order_id = str(event.client_order_id)
        if order_id in self._waiting and order_id not in self._own_cancels:
            # Ended before it reached the venue, and not by this strategy: its receipts say why.
            self._ended_unplaced(order_id)
            return
        self._waiting.pop(order_id, None)
        self._cycle.on_order_canceled(order_id, self._now())
        self._settle(self._now())

    def _ended_unplaced(self, order_id: str) -> None:
        item = self._waiting.get(order_id)
        status, detail = "canceled", ""
        try:
            view = facilities.items().get(item or "")
            if view is not None:
                last = view["events"][-1]
                status, detail = str(last.get("status")), str(last.get("detail") or "")
        except Exception as error:
            log.warning(f"receipts not read: {error}")
        self._not_placed(order_id, status, detail, self._now())

    def on_order_expired(self, event: Any) -> None:
        self.on_order_canceled(event)

    def on_order_rejected(self, event: Any) -> None:
        self._waiting.pop(str(event.client_order_id), None)
        self._cycle.on_order_rejected(str(event.client_order_id), str(event.reason), self._now())

    def on_order_denied(self, event: Any) -> None:
        self._waiting.pop(str(event.client_order_id), None)
        self._cycle.on_order_rejected(str(event.client_order_id), str(event.reason), self._now())

    def on_order_modify_rejected(self, event: Any) -> None:
        # The warden refused the new price: the order stays at the venue at its own.
        order_id = str(event.client_order_id)
        if order_id in self._waiting:
            self._not_placed(order_id, "rejected", str(event.reason), self._now())

    def on_order_cancel_rejected(self, event: Any) -> None:
        self._cycle.on_cancel_rejected(str(event.client_order_id))


def _symbol(instrument_id: str) -> str:
    return instrument_id.split(".", 1)[0]


def _with_venue(quote: t.OptionQuote, venue: str) -> t.OptionQuote:
    contract = quote.contract
    if "." in contract.instrument_id:
        return quote
    return replace(
        quote, contract=replace(contract, instrument_id=f"{contract.instrument_id}.{venue}")
    )
