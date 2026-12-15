"""Sells two-week BTC coin-margined options struck at the 30-day average, as a hosted strategy.

The bundle is all its code: the daily rule (`rule`), the daily cycle (`cycle`), the chaser's
pricing (`chaser`) and its reads of the venue's public endpoints (`market`). It imports
nothing of the service but the platform interface (`sunshine`). Its settings are the
bundle's `settings.json` (`SmaStrikeConfig`).

What it decides is its own; its orders leave through the node's only execution client to its
warden and each waits for a human's approval at the signer. The platform's default commands
(pause opens, resume, close now) act at the warden; its own commands (`choices`: 杠杆, 到期天数,
价差上限) set the terms of its next open, kept in its storage. Its report (`report`) says what it
holds, what that bets on and how much room is left, its size, and when it decides next.

What it reads: the account the warden reports to the node; the index, the option chain and
the book of the contract being worked from the venue's public REST endpoints, through the
node's egress proxy. It remembers which day was decided and the positions it holds (its
book), and decides from its own book. On every start and before each decision, it sets its
book to the family's short options the venue holds (it only sells to open), from a read the
warden confirms: that is how it inherits a position opened before it ran, and how fills it
did not see (while it was down, or the warden's close of every short) reach its book. Until
such a read, and while its memory cannot be read, it does not decide; why is said in the chat
once, then every 15 minutes. Its decisions and its own alerts reach the human through
`notify`.

Each of its orders may wait for a human's approval before it reaches the venue. The chaser
steps, and spends its patience, only while the order is at the venue: the seller reads that
from its warden's receipts (`sunshine.items`; no framework event says it here, since the
node's OrderAccepted and OrderUpdated mean the warden took the order or its new price). A
reprice is the chaser's cancel and resubmit folded into one `modify_order`, so the warden
sees a reprice of the same open, in the same cycle. An open the human does not approve
(undone, or expired unapproved) ends the day: no other open is sent that day.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from dataclasses import asdict
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from typing import Any

from nautilus_trader.common import TimeEvent
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import ClientOrderId, Currency, InstrumentId, OrderSide, TimeInForce
from nautilus_trader.model import Venue as VenueId
from nautilus_trader.trading import Strategy

import sunshine
from sunshine.commands import Button, Command, Reply, utc

import choices
from chaser import ChaserParams, Intent, Submit
from cycle import DailyCycle, DecisionRecord, Refused
from market import OkxPublic, Poller
from rule import DailyPrice, OptionContract, OptionKind, OptionQuote, Params, Position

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

SETTINGS = (
    "venue",
    "family",
    "index_symbol",
    "check_time_utc",
    "ma_window_days",
    "expiry_days",
    "leverage",
    "max_spread_ratio",
    "chaser",
    "catchup_hours",
    "clock_interval_secs",
)


def _refuse_unknown(names: Any) -> None:
    """An approved setting this class does not read would be ignored without a word: a
    misspelt check time would trade at another."""
    unknown = sorted(set(names) - set(SETTINGS))
    if unknown:
        raise ValueError(f"unknown settings for the option seller: {', '.join(unknown)}")


class SmaStrikeConfig(StrategyConfig):
    """The bundle's `settings.json`. Values marked "backtest" in the strategy's records come
    from the replicated three-year backtest; the rest are starting points to tune on demo:

    - `check_time_utc` ("HH:MM", backtest; OKX options settle at 08:00), `ma_window_days`
      (backtest), `expiry_days` ({min, max, target}, backtest), `leverage` (equity times this
      is the notional sold), `max_spread_ratio` (widest spread, as a share of mid, it sells at);
    - `chaser`: `step_secs`, `open_timeout_secs`, `step_spread_fraction` (share of the spread
      given up per step) and `close_cap_mark_ratio` (a close never pays more than mark times
      this);
    - `catchup_hours` (how late a day may still be decided), `clock_interval_secs`;
    - `venue`, `family` and `index_symbol`: what it trades and the index it reads.
    """

    def __init__(self, **settings: Any) -> None:
        _refuse_unknown(settings)
        super().__init__()
        for name in SETTINGS:
            setattr(self, name, settings.get(name))


class Settings:
    def __init__(self, raw: dict[str, Any]) -> None:
        missing = [name for name in SETTINGS if raw.get(name) is None]
        if missing:
            raise ValueError(f"missing settings for the option seller: {', '.join(missing)}")
        days, chaser = raw["expiry_days"], raw["chaser"]
        hours, minutes = str(raw["check_time_utc"]).split(":")
        self.venue = str(raw["venue"])
        self.family = str(raw["family"])
        self.index_symbol = str(raw["index_symbol"])
        self.check_time = time(int(hours), int(minutes))
        self.params = Params(
            ma_window=int(raw["ma_window_days"]),
            min_days=int(days["min"]),
            max_days=int(days["max"]),
            target_days=int(days["target"]),
            leverage=Decimal(str(raw["leverage"])),
            max_spread_ratio=Decimal(str(raw["max_spread_ratio"])),
        )
        self.chaser = ChaserParams(
            step_secs=int(chaser["step_secs"]),
            open_timeout_secs=int(chaser["open_timeout_secs"]),
            step_spread_fraction=Decimal(str(chaser["step_spread_fraction"])),
            close_cap_mark_ratio=Decimal(str(chaser["close_cap_mark_ratio"])),
        )
        self.catchup = timedelta(hours=float(raw["catchup_hours"]))
        self.clock_interval_secs = int(raw["clock_interval_secs"])


class Ambiguous(sunshine.VenueUnread):
    """More than one position it could own: it cannot tell which is its own."""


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


def _say(text: str) -> None:
    """What the human hears from this strategy's code, marked as such by the warden."""
    try:
        sunshine.notify(text[: sunshine.MAX_TEXT])
    except Exception as error:
        log.warning(f"notice not sent: {error}")


def _left(left: timedelta) -> str:
    """How long until expiry, in days, or in hours on the last day."""
    if left.total_seconds() <= 0:
        return "0 小时"
    if left.days >= 1:
        return f"{left.days} 天"
    return f"{max(int(left.total_seconds() // 3600), 1)} 小时"


def _symbol(instrument_id: str) -> str:
    return instrument_id.split(".", 1)[0]


class SmaStrike(Strategy):
    def __init__(self, config: SmaStrikeConfig) -> None:
        # The framework, refused by the config class, makes it without arguments and sets
        # each setting on it as an attribute; refused here, the strategy is not added.
        _refuse_unknown(vars(config))
        super().__init__(config)
        self._settings = Settings(vars(config))
        self._venue = VenueId(self._settings.venue)
        self._currency = Currency.from_str(self._settings.family.split("-")[0])
        # The human's choices from its commands; None until read from its storage.
        self._chosen: dict[str, str] | None = None
        # The last day whose decision it knows is done, for its report.
        self._decided_day: date | None = None
        self._fresh_run()

    def _fresh_run(self) -> None:
        """What one run of the strategy uses, from its start to its stop."""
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
        self._okx = OkxPublic(os.environ.get("ARB_ENV", "demo") != "live", check)
        self._poller = Poller(
            self._okx,
            self._settings.index_symbol,
            self._settings.params.ma_window,
            check,
            POLL_SECS,
            _say,
        )
        # The positions it holds; None until set from the venue at the start of the run.
        self._book: dict[str, Decimal] | None = None
        self._book_read: datetime | None = None
        self._last_fill: datetime | None = None
        self._stuck_said: datetime | None = None
        self._chain: list[OptionQuote] = []
        self._chain_at: datetime | None = None
        self._chain_lock = threading.Lock()
        self._reading = threading.Lock()
        self._cycle = DailyCycle(
            self._settings.params,
            self._settings.chaser,
            self,
            check,
            self._settings.catchup,
            self._reread,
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
        self._okx.close()

    def _on_clock(self, _event: TimeEvent) -> None:
        # The framework does not cancel a strategy's timers when it stops.
        if not self.is_running():
            return
        self._tick(self._cycle.on_clock if self._begun else self._begin)

    def _begin(self, now: datetime) -> None:
        """The cycle starts once nothing is left working.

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
        # The terms of its next open, as the human last chose them, before it decides.
        self._choices()
        self._book = self._own_book()
        self._cycle.on_start(now)
        self._begun = True

    def _reread(self, deciding: bool) -> None:
        """Its book again from the venue: always before a decision, and every little while
        as it waits for a position to go. The warden's close of every short (立刻平仓) buys
        back without this strategy's orders, so no fill of its says so."""
        now = self._now()
        if deciding or self._book_read is None or now - self._book_read >= REREAD_EVERY:
            self._book = self._own_book()

    def _own_book(self) -> dict[str, Decimal]:
        """The family's short options the venue holds, kept as its book.

        Raises VenueUnread when the venue's account could not be read whole, and
        MemoryUnavailable when the book cannot be kept: it is then not decided on.
        """
        book = self._venue_book()
        raw = sunshine.recall(BOOK_KEY)
        kept = None if raw is None else {i: Decimal(c) for i, c in json.loads(raw).items()}
        if kept != book:
            self._save_book(book)
            held = ", ".join(f"{c} {i}" for i, c in sorted(book.items())) or "nothing"
            if kept is None:
                _say(f"first start: holding {held} at the venue, recorded as this strategy's")
            else:
                was = ", ".join(f"{c} {i}" for i, c in sorted(kept.items())) or "nothing"
                _say(f"the venue holds {held}; its book said {was}; it now holds that")
        self._book_read = self._now()
        self._stuck_said = None
        return book

    @staticmethod
    def _save_book(book: dict[str, Decimal]) -> None:
        """Raises MemoryUnavailable when the book is not kept."""
        sunshine.remember(BOOK_KEY, json.dumps({i: str(c) for i, c in sorted(book.items())}))

    def _venue_book(self) -> dict[str, Decimal]:
        """The family's live short options in the warden's read of the venue just now: what
        this strategy trades, since it only sells to open. Anything else is not its own."""
        now = self._now()
        book: dict[str, Decimal] = {}
        for held in sunshine.account()["positions"]:
            symbol = _symbol(str(held["instrument"]))
            contracts = Decimal(str(held["contracts"]))
            if not self._is_option(symbol) or contracts >= 0:
                continue
            iid = f"{symbol}.{self._settings.venue}"
            contract = self._contract(iid)
            if contract is None:
                # A position of its kind it cannot judge is not taken as nothing.
                raise sunshine.VenueUnread(f"{iid} is held but not loaded")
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
        except sunshine.MemoryUnavailable as error:
            log.warning(f"memory unavailable, not deciding: {error}")
        except sunshine.VenueUnread as error:
            log.warning(f"the venue's positions are not known, not deciding: {error}")
            self._stuck(f"not deciding: {error}")
        except Exception:
            log.exception("tick failed")

    def _stuck(self, why: str) -> None:
        """Said in the chat once, then every REMIND_EVERY while it lasts: never a silent stall."""
        now = self._now()
        if self._stuck_said is None or now - self._stuck_said >= REMIND_EVERY:
            self._stuck_said = now
            _say(why)

    def _follow(self, now: datetime) -> None:
        """Tells the cycle which of its waiting orders reached the venue, or never will."""
        known = {o: i for o, i in self._waiting.items() if i is not None}
        if not known:
            return
        try:
            items = sunshine.items()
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
        self._cycle.on_order_rejected(said, now)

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

    # -- what the cycle reads ----------------------------------------------------------

    def history(self) -> list[DailyPrice]:
        return self._poller.history()

    def equity(self) -> Decimal | None:
        account = self.portfolio.account(venue=self._venue)
        if account is None:
            return None
        total = account.balance_total(self._currency)
        return None if total is None else total.as_decimal()

    def _is_option(self, instrument_id: str) -> bool:
        symbol = _symbol(instrument_id)
        return symbol.startswith(f"{self._settings.family}-") and symbol.endswith(("-C", "-P"))

    def position(self) -> Position | None:
        """The option it holds, by its own book; an expired one is held no more: the framework
        sends no event when an option expires on a live venue."""
        if self._book is None:
            raise sunshine.VenueUnread("the book is not read yet")
        now = self._now()
        live = []
        for iid, contracts in self._book.items():
            contract = self._contract(iid)
            if contract is not None and contract.expiry > now and contracts != 0:
                live.append(Position(contract, contracts))
        if len(live) > 1:
            raise RuntimeError("more than one option position is open")
        return live[0] if live else None

    def quotes(self) -> list[OptionQuote]:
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
            chain = self._okx.option_chain(self._settings.family, self._settings.venue)
            with self._chain_lock:
                self._chain, self._chain_at = chain, datetime.now(UTC)
        except Exception as error:
            log.warning(f"option chain not read: {error!r}")
        finally:
            self._reading.release()

    def quote(self, instrument_id: str) -> OptionQuote | None:
        contract = self._contract(instrument_id)
        snapshot = self._poller.snapshots().get(_symbol(instrument_id))
        if contract is None or snapshot is None:
            return None
        return OptionQuote(contract, snapshot.bid, snapshot.ask, None, snapshot.mark)

    def _contract(self, instrument_id: str) -> OptionContract | None:
        """The contract's terms from the venue's definition, as the node loaded it."""
        instrument = self.cache.instrument(InstrumentId.from_str(instrument_id))
        if instrument is None:
            return None
        expiry: datetime = instrument.expiration_utc
        return OptionContract(
            instrument_id=instrument_id,
            kind=OptionKind.PUT if str(instrument.raw_symbol).endswith("-P") else OptionKind.CALL,
            strike=Decimal(str(instrument.strike_price)),
            expiry=expiry.astimezone(UTC),
            multiplier=Decimal(str(instrument.multiplier)),
            lot_size=Decimal(str(instrument.lot_size or instrument.size_increment)),
            min_quantity=Decimal(str(instrument.min_quantity or instrument.size_increment)),
            price_tick=Decimal(str(instrument.price_increment)),
        )

    # -- what the cycle keeps and says -------------------------------------------------

    def get_decision(self, day: date) -> DecisionRecord | None:
        raw = sunshine.recall(DECISION_KEY)
        if raw is None:
            return None
        record = _record(json.loads(raw))
        if record.done:
            self._decided_day = record.day
        return record if record.day == day else None

    def save_decision(self, record: DecisionRecord) -> None:
        if record.done:
            self._decided_day = record.day
        try:
            sunshine.remember(DECISION_KEY, json.dumps(asdict(record), default=str))
        except Exception as error:
            # The day may then be decided again after a restart; the position it opened is
            # read from the venue, so that decision holds instead of opening twice.
            log.warning(f"the decision could not be kept: {error}")

    def alert(self, message: str) -> None:
        _say(message)

    def decided(self, record: DecisionRecord, position: Position | None) -> None:
        held = (
            f"; holding {position.contracts} {position.contract.instrument_id}" if position else ""
        )
        what = f" {record.contracts} {record.instrument_id}" if record.instrument_id else ""
        _say(f"{record.day} {record.action}{what}: {record.reason}{held}")

    # -- its commands and report (`sunshine.commands`) ------------------------------------

    def _choices(self) -> dict[str, str]:
        """The human's choices; raises MemoryUnavailable while its storage cannot be read."""
        if self._chosen is None:
            self._chosen = choices.parse(sunshine.recall(choices.KEY))
            self._cycle.params = choices.apply(self._settings.params, self._chosen)
        return self._chosen

    def commands(self) -> list[Command]:
        params = self._cycle.params
        return [
            Command(
                c.name,
                c.description,
                [[Button(text, data) for data, text in c.buttons]],
                choices.current(params, c),
            )
            for c in choices.CHOICES
        ]

    def report(self) -> dict[str, Any]:
        """What it holds, what that bets on and the room left, its size, and its next decision;
        every text in Chinese (report.schema.json)."""
        now = self._now()
        decided = self._decided_day == now.astimezone(UTC).date()
        next_at = utc(choices.next_decision(now, self._settings.check_time, decided))
        report: dict[str, Any] = {"version": 1, "next_at": next_at}
        if self._book is None:
            return {**report, "summary": "启动中，还没读到持仓", "state": "启动中"}
        held = self.position()
        if held is None:
            working = self._cycle.working_contract is not None
            summary = "空仓，有一笔开仓单在办理" if working else "空仓，等下一次决策"
            return {**report, "summary": summary, "state": "下单中" if working else "空仓"}
        contract = held.contract
        coin = self._settings.family.split("-")[0]
        put = contract.kind is OptionKind.PUT
        short = held.contracts < 0
        size = abs(held.contracts)
        strike = f"{contract.strike:,.0f}"
        side = "空单" if short else "多单"
        summary = (
            f"持有 {size.normalize():f} 张 {contract.strike.normalize():f} "
            f"{'看跌' if put else '看涨'}{side}，剩 {_left(contract.expiry - now)}到期"
        )
        position: dict[str, Any] = {
            "instrument": _symbol(contract.instrument_id),
            "side": "short" if short else "long",
            "size": {"value": float(size), "kind": "count", "unit": "张"},
            "expires_at": utc(contract.expiry),
        }
        if short:
            position["note"] = f"赌到期前 {coin} 不{'跌破' if put else '涨过'} {strike}"
        metrics: list[dict[str, Any]] = []
        details: list[dict[str, str]] = []
        spot = self._poller.spot()
        if spot is not None:
            room = (spot - contract.strike) / spot if put else (contract.strike - spot) / spot
            metrics += [
                {"name": "现价", "value": float(spot), "kind": "price", "unit": "USD"},
                {"name": "距行权价", "value": float(room), "kind": "percent"},
            ]
            if short and room <= 0:
                details.append(
                    {
                        "format": "markdown",
                        "text": f"现价**已越过 {strike}**，{{at: {next_at}}} 检查时平仓。",
                    }
                )
        notional = size * contract.multiplier
        metrics.append({"name": "名义", "value": float(notional), "kind": "amount", "unit": coin})
        equity = self.equity()
        if equity is not None and equity > 0:
            leverage = float(notional / equity)
            metrics.append({"name": "实际杠杆", "value": leverage, "kind": "ratio", "unit": "倍"})
        if short and not details:
            details.append(
                {
                    "format": "markdown",
                    "text": f"每天检查时价格**越过 {strike}** 就平仓，否则持有到期。",
                }
            )
        return {
            **report,
            "summary": summary,
            "state": "持仓中",
            "positions": [position],
            "metrics": metrics,
            "details": details,
        }

    def on_command(self, command: str, data: str | None) -> Reply:
        choice = choices.by_name(command)
        if choice is None or data not in {d for d, _ in choice.buttons}:
            return Reply("这个选项已经不在了，请刷新页面")
        try:
            chosen = {**self._choices(), choice.name: data}
            sunshine.remember(choices.KEY, choices.dump(chosen))
        except sunshine.MemoryUnavailable:
            return Reply("没有改：策略的存储暂时读不到，请稍后再试")
        self._chosen = chosen
        self._cycle.params = choices.apply(self._settings.params, chosen)
        return Reply(f"{choice.description}改为 {choices.words(choice, data)}，下次开仓起生效")

    # -- orders: through the node's only execution client, to the warden ---------------

    def submit(self, order: Submit, now: datetime) -> str:
        instrument = self.cache.instrument(InstrumentId.from_str(order.contract.instrument_id))
        if instrument is None:
            raise Refused(f"instrument: {order.contract.instrument_id} is not loaded")
        side = OrderSide.SELL if order.intent is Intent.SELL_OPEN else OrderSide.BUY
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
            self.modify_order(
                working.client_order_id, price=instrument.make_price(float(order.price))
            )
            return str(working.client_order_id)
        limit = self.order_factory.limit(
            instrument_id=instrument.id,
            order_side=side,
            quantity=instrument.make_qty(float(order.contracts), round_down=True),
            price=instrument.make_price(float(order.price)),
            time_in_force=TimeInForce.GTC,
        )
        self._waiting[str(limit.client_order_id)] = None
        self.submit_order(limit)
        # The warden's answer comes back as an order event: accepted, or rejected with why.
        return str(limit.client_order_id)

    def cancel(self, order_id: str) -> None:
        order = self.cache.order(ClientOrderId(order_id))
        if order is None or not order.is_open:
            return
        if order_id not in self._waiting and self._held_cancel is None:
            # At the venue: held until the tick ends, in case the chaser resubmits at once.
            self._held_cancel = order_id
            return
        self._own_cancels.add(order_id)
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
            self._save_book(self._book)
        except Exception as error:
            _say(f"the book could not be kept after a fill: {error}")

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
            view = sunshine.items().get(item or "")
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
        self._cycle.on_order_rejected(str(event.reason), self._now())

    def on_order_denied(self, event: Any) -> None:
        self._waiting.pop(str(event.client_order_id), None)
        self._cycle.on_order_rejected(str(event.reason), self._now())

    def on_order_modify_rejected(self, event: Any) -> None:
        # The warden refused the new price: the order stays at the venue at its own.
        order_id = str(event.client_order_id)
        if order_id in self._waiting:
            self._not_placed(order_id, "rejected", str(event.reason), self._now())

    def on_order_cancel_rejected(self, event: Any) -> None:
        self._cycle.on_cancel_rejected(str(event.client_order_id))
