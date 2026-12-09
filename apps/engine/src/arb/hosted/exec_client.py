"""The hosted node's execution client: every order command becomes an order request to the warden.

A hosted strategy is an ordinary NautilusTrader strategy. Its `submit_order`, `modify_order`
and `cancel_order` arrive here, the only execution client its node has, and leave as order
requests over `orders.sock`. The warden's gate, `OrderRouter` and item key decide; nothing in
this process can reach a trading client. What the warden answers, and what the signing
machine's receipts later say, come back to the strategy as the framework's order events.

    strategy call                  order request            events the strategy sees
    submit_order(limit SELL)       open                     submitted, then rejected, or accepted
    submit_order(limit BUY)        close of an earlier open   and later filled / canceled / expired
    modify_order(price=...)        reprice of that open     updated, or modify rejected
    cancel_order(...)              cancel of that open      canceled, or cancel rejected

The request id of a submit is the order's client order id; of a modify or cancel, the
command's id. The item the warden writes carries it, and a request id that has an item is
answered with that order, so a request sent again after a lost answer is never placed twice.

The risk layer takes sell-to-open and buy-to-close only (`arb.hosted.desk`): anything else is
rejected, here when it cannot be said as an order request, otherwise by the warden.

Built on the framework's own base for Python adapters (`nautilus_trader.live.clients`,
documented under "Python Adapter Interface").
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from nautilus_trader.config import ExecutionClientConfig
from nautilus_trader.live.clients import ExecutionClient, ExecutionClientFactory
from nautilus_trader.model import (
    AccountBalance,
    AccountId,
    AccountType,
    ClientOrderId,
    Currency,
    ExecutionMassStatus,
    InstrumentId,
    LiquiditySide,
    Money,
    OmsType,
    OrderSide,
    OrderStatus,
    OrderStatusReport,
    OrderType,
    PositionSide,
    PositionStatusReport,
    TimeInForce,
    TradeId,
    Venue,
    VenueOrderId,
)

from arb.hosted.link import (
    LinkDown,
    WardenLink,
    cancel_action,
    close_action,
    open_action,
    reprice_action,
)
from arb.hosted.wire import DECISIONS, RETRY
from arb.risk.router import DRY_RUN_ORDER_ID

# A receipt saying the signer sent the item to the venue, or the venue has it.
AT_VENUE = frozenset({"sent", "working"})

log = logging.getLogger(__name__)

CLIENT_NAME = "WARDEN"
FOLLOW_SECS = 2.0
# The account is read again every this many rounds of following receipts.
ACCOUNT_ROUNDS = 15
DRY_RUN = "dry run: the order passed the risk gate and was not sent"


class WardenExecConfig(ExecutionClientConfig):
    def __init__(self, *, strategy: str, socket: str, venue: str, **_kwargs: Any) -> None:
        super().__init__()
        self.strategy = strategy
        self.socket = socket
        self.venue = venue


@dataclass(slots=True)
class _Followed:
    """An order the signer has not finished with, and the request its receipts are under."""

    request_id: str
    item: str
    seen: int = 0
    filled: Decimal = Decimal(0)
    # For a reprice not yet at the venue: the order it replaces, followed again (at its own
    # price) if the reprice ends first, since the signer cancels a parent only on placing.
    replaces: _Followed | None = None
    replaced_price: Any = None


@dataclass(frozen=True, slots=True)
class _Unanswered:
    """A request whose answer was lost: asked again, under the same id, until one comes."""

    request_id: str
    action: dict[str, Any]
    order_id: str
    command: Any = None


class WardenExecutionClient(ExecutionClient):
    def __init__(
        self, *, name: str, config: WardenExecConfig, cache: Any, clock: Any, trader_id: Any
    ) -> None:
        super().__init__(
            name=name,
            config=config,
            cache=cache,
            clock=clock,
            trader_id=trader_id,
            venue=Venue(config.venue),
            account_id=AccountId(f"{config.venue}-{config.strategy}"),
            account_type=AccountType.MARGIN,
            oms_type=OmsType.NETTING,
        )
        self._suffix = f".{config.venue}"
        self._venue = config.venue
        self._link = WardenLink(config.socket, config.strategy)
        self._following: dict[str, _Followed] = {}
        self._unanswered: list[_Unanswered] = []

    # Lifecycle -----------------------------------------------------------------------------

    async def _connect(self) -> None:
        # Without its warden the strategy could not trade: the node does not start.
        await self._report_account()
        self.create_task(self._follow(), "receipts")

    async def _disconnect(self) -> None:
        await self._link.close()

    async def _generate_mass_status(self, lookback_mins: int | None) -> ExecutionMassStatus:
        """What the node had before it started, from the warden: its orders still working,
        from the item store and the signer's receipts, and its positions, from the venue.

        The framework reconciles its cache with these at start, so a strategy that restarts
        finds its working orders, under the client order ids it gave them, and its positions.
        """
        orders = await self._link.book()
        book = await self._link.account()
        now = self.clock.timestamp_ns()
        mass = ExecutionMassStatus(self.client_id, self.account_id, Venue(self._venue), now)
        reports = []
        for o in orders:
            instrument_id = InstrumentId.from_str(o["instrument"] + self._suffix)
            instrument = self.cache.instrument(instrument_id)
            if instrument is None:
                log.warning(f"{o['request_id']}: {instrument_id} is not loaded; not reconciled")
                continue
            filled = Decimal(o["filled"])
            reports.append(
                OrderStatusReport(
                    self.account_id,
                    instrument_id,
                    VenueOrderId(o["item"]),
                    OrderSide.SELL if o["side"] == "sell" else OrderSide.BUY,
                    OrderType.LIMIT,
                    TimeInForce.GTC,
                    OrderStatus.PARTIALLY_FILLED if filled > 0 else OrderStatus.ACCEPTED,
                    instrument.make_qty(Decimal(o["size"])),
                    instrument.make_qty(filled),
                    now,
                    now,
                    now,
                    client_order_id=ClientOrderId(o["request_id"]),
                    price=instrument.make_price(Decimal(o["price"])),
                )
            )
            self._following[o["request_id"]] = _Followed(
                o["follow"], o["item"], seen=int(o["seen"]), filled=Decimal(o["own_filled"])
            )
        mass.add_order_reports(reports)
        positions = []
        for held in book.get("positions", []):
            # The warden names a position with the engine's id, which carries the venue.
            symbol = str(held["instrument"]).removesuffix(self._suffix)
            instrument_id = InstrumentId.from_str(symbol + self._suffix)
            instrument = self.cache.instrument(instrument_id)
            contracts = Decimal(held["contracts"])
            if instrument is None or contracts == 0:
                continue
            if "avg_price" not in held:
                # The framework recovers a position only with its open price.
                log.warning(f"{instrument_id}: the venue gave no open price; not reconciled")
                continue
            positions.append(
                PositionStatusReport(
                    self.account_id,
                    instrument_id,
                    PositionSide.SHORT if contracts < 0 else PositionSide.LONG,
                    instrument.make_qty(abs(contracts)),
                    now,
                    now,
                    avg_px_open=Decimal(held["avg_price"]),
                )
            )
        mass.add_position_reports(positions)
        return mass

    async def _report_account(self) -> None:
        book = await self._link.account()
        currency = Currency.from_str(book["currency"])
        # Unknown while the venue cannot be read; the warden's gate refuses orders then.
        total = Money.from_str(f"{book.get('equity') or 0} {currency.code}")
        zero = Money.from_str(f"0 {currency.code}")
        self.generate_account_state(
            [AccountBalance(total, zero, total)], [], True, self.clock.timestamp_ns()
        )

    async def _query_account(self, command: Any) -> None:
        await self._report_account()

    async def _query_order(self, command: Any) -> None:
        await self._round()

    # Commands ------------------------------------------------------------------------------

    def _symbol(self, order: Any) -> str:
        return str(order.instrument_id).removesuffix(self._suffix)

    async def _parent(self, order: Any, params: dict[str, Any] | None) -> str | None:
        """The open request a buy closes: the one named, or the latest placed on its instrument."""
        named = (params or {}).get("parent")
        if named:
            return str(named)
        book = await self._link.account()
        symbol = self._symbol(order)
        return next(
            (o["request_id"] for o in book.get("opens", []) if o["instrument"] == symbol), None
        )

    async def _submit_order(self, command: Any) -> None:
        order = command.order
        if order.order_type != OrderType.LIMIT:
            self._reject(order, "only limit orders can be handed to the warden")
            return
        action: dict[str, Any]
        if order.side == OrderSide.SELL:
            action = open_action(self._symbol(order), "sell", order.quantity, order.price)
        else:
            try:
                parent = await self._parent(order, command.params)
            except LinkDown as e:
                self._reject(order, f"the warden did not answer ({e}); nothing was sent")
                return
            if parent is None:
                self._reject(order, "a buy closes an earlier sell, and none was placed here")
                return
            action = close_action(parent, self._symbol(order), order.quantity, order.price)
        self.generate_order_submitted(order)
        asked = _Unanswered(str(order.client_order_id), action, str(order.client_order_id))
        await self._ask(asked)

    async def _submit_order_list(self, command: Any) -> None:
        for order in command.order_list.orders:
            self._reject(order, "order lists cannot be handed to the warden")

    async def _modify_order(self, command: Any) -> None:
        order = self.cache.order(command.client_order_id)
        if order is None:
            return
        only_price = (
            command.price is not None
            and command.trigger_price is None
            and command.quantity in (None, order.quantity)
        )
        if not only_price:
            self._modify_rejected(order, "only the price of a working order can change", command)
            return
        action = reprice_action(str(order.client_order_id), command.price)
        await self._ask(
            _Unanswered(str(command.command_id), action, str(order.client_order_id), command)
        )

    async def _cancel_order(self, command: Any) -> None:
        action = cancel_action(str(command.client_order_id))
        await self._ask(
            _Unanswered(str(command.command_id), action, str(command.client_order_id), command)
        )

    async def _cancel_all_orders(self, command: Any) -> None:
        orders = self.cache.orders_open(
            instrument_id=command.instrument_id, strategy_id=command.strategy_id
        )
        for n, order in enumerate(orders):
            if command.order_side is None or order.side == command.order_side:
                own = str(order.client_order_id)
                await self._ask(
                    _Unanswered(f"{command.command_id}-{n}", cancel_action(own), own, command)
                )

    # Answers -------------------------------------------------------------------------------

    async def _ask(self, asked: _Unanswered) -> None:
        try:
            outcome = await self._link.order(asked.request_id, asked.action)
        except LinkDown:
            # It may have been placed: only the warden can say, so it is asked again.
            if asked not in self._unanswered:
                self._unanswered.append(asked)
            return
        if outcome.get("status") == RETRY:
            if asked not in self._unanswered:
                self._unanswered.append(asked)
            return
        if asked in self._unanswered:
            self._unanswered.remove(asked)
        self._answered(asked, outcome)

    def _answered(self, asked: _Unanswered, outcome: dict[str, Any]) -> None:
        order = self.cache.order(ClientOrderId(asked.order_id))
        if order is None:
            return
        kind = asked.action["kind"]
        status = outcome.get("status")
        detail = str(outcome.get("detail") or status)
        item = outcome.get("order_id")
        placed = status == "submitted" and isinstance(item, str) and item != DRY_RUN_ORDER_ID
        if kind in ("open", "close"):
            if placed:
                # Accepted means the warden took it. The framework rejects an order left
                # unconfirmed for half a minute, and a signing machine waiting for a human's
                # approval may hold one far longer.
                self._following[asked.order_id] = _Followed(asked.request_id, str(item))
                self.generate_order_accepted(
                    order, VenueOrderId(str(item)), self.clock.timestamp_ns()
                )
            else:
                self._reject(order, DRY_RUN if status == "submitted" else detail)
        elif kind == "reprice":
            if placed:
                # The signer replaces the order: its receipts now arrive under this request,
                # and count the new item's own fill, from zero (a reprice is cut to what its
                # parent left unfilled).
                self._following[asked.order_id] = _Followed(
                    asked.request_id,
                    str(item),
                    replaces=self._following.get(asked.order_id),
                    replaced_price=order.price,
                )
                self.generate_order_updated(
                    order,
                    VenueOrderId(str(item)),
                    order.quantity,
                    asked.command.price,
                    None,
                    None,
                    self.clock.timestamp_ns(),
                )
            else:
                reason = DRY_RUN if status == "submitted" else detail
                self._modify_rejected(order, reason, asked.command)
        elif status != "canceled":
            self.generate_order_cancel_rejected(
                order,
                order.venue_order_id,
                detail,
                self.clock.timestamp_ns(),
                asked.command.command_id,
            )
        # A cancel the warden took is confirmed by the canceled order's receipt.

    def _reject(self, order: Any, reason: str) -> None:
        self.generate_order_rejected(order, reason, self.clock.timestamp_ns(), False)

    def _modify_rejected(self, order: Any, reason: str, command: Any) -> None:
        self.generate_order_modify_rejected(
            order, order.venue_order_id, reason, self.clock.timestamp_ns(), command.command_id
        )

    # Receipts ------------------------------------------------------------------------------

    async def _follow(self) -> None:
        rounds = 0
        while True:
            await asyncio.sleep(FOLLOW_SECS)
            rounds += 1
            try:
                await self._round()
                if rounds % ACCOUNT_ROUNDS == 0:
                    await self._report_account()
            except LinkDown:
                continue

    async def _round(self) -> None:
        for asked in list(self._unanswered):
            await self._ask(asked)
        for order_id, followed in list(self._following.items()):
            events = await self._link.status(followed.request_id)
            # A reprice answered meanwhile moved this order's receipts to another request.
            if self._following.get(order_id) is followed:
                await self._receipts(order_id, followed, events)

    async def _receipts(
        self, order_id: str, followed: _Followed, events: list[dict[str, Any]]
    ) -> None:
        order = self.cache.order(ClientOrderId(order_id))
        if order is None:
            del self._following[order_id]
            return
        decided = next((n for n, e in enumerate(events) if e.get("status") in DECISIONS), None)
        if decided is None:
            return
        # Every event after the desk's decision came from one of the signer's receipts.
        receipts = events[decided + 1 :]
        venue_order_id = VenueOrderId(followed.item)
        for event in receipts[followed.seen :]:
            followed.seen += 1
            status = event.get("status")
            detail = str(event.get("detail") or status)
            now = self.clock.timestamp_ns()
            if status in AT_VENUE:
                if followed.replaces is not None:
                    await self._parent_filled(order, followed.replaces)
                followed.replaces = None
                continue
            replaced = followed.replaces
            if replaced is not None and status in ("rejected", "voided", "expired"):
                # The new price never reached the venue: the order there is still the one it
                # would have replaced, at its own price.
                log.warning(f"{order_id}: its reprice ended {status} ({detail}); the order stays")
                self._following[order_id] = replaced
                self.generate_order_updated(
                    order,
                    VenueOrderId(replaced.item),
                    order.quantity,
                    followed.replaced_price,
                    None,
                    None,
                    now,
                )
                return
            if status == "filled":
                self._filled(order, followed, event)
            elif status == "canceled":
                self.generate_order_canceled(order, venue_order_id, now)
            elif status == "expired":
                self.generate_order_expired(order, venue_order_id, now)
            elif status in ("rejected", "voided"):
                # An accepted order can only end as canceled; the reason is in the log.
                log.warning(f"{order_id} ended {status}: {detail}")
                self.generate_order_canceled(order, venue_order_id, now)
            else:
                continue
            del self._following[order_id]
            return

    async def _parent_filled(self, order: Any, parent: _Followed) -> None:
        """What the order a reprice replaced filled before the signer took it down.

        The signer places a reprice only once its parent is done at the venue, and writes the
        parent's last receipt first: `filled`, with what it filled and at what average price,
        or `canceled`. The reprice is cut to what the parent left, so the node's order keeps
        its quantity: the parent's fill and the reprice's own add up to it.
        """
        events = await self._link.status(parent.request_id)
        filled = [e for e in events if e.get("status") == "filled"]
        if filled:
            # Its own trade id: the parent's receipts are not followed one by one any more.
            parent.seen = len(events)
            self._filled(order, parent, filled[-1])

    def _filled(self, order: Any, followed: _Followed, event: dict[str, Any]) -> None:
        """`event` carries the receipt's cumulative fill as fields (`fill`: size, avg_price)."""
        fill = event.get("fill")
        if not isinstance(fill, dict):
            log.warning(f"{followed.request_id}: a filled receipt without its fill; not reported")
            return
        size, price = str(fill["size"]), str(fill["avg_price"])
        new = Decimal(size) - followed.filled
        instrument = self.cache.instrument(order.instrument_id)
        if new <= 0 or instrument is None:
            return
        followed.filled += new
        self.generate_order_filled(
            order,
            VenueOrderId(followed.item),
            None,
            # The signer reports one cumulative fill per item.
            TradeId(f"{followed.item[:24]}-{followed.seen}"),
            instrument.make_qty(new),
            instrument.make_price(Decimal(price)),
            instrument.quote_currency,
            None,
            LiquiditySide.NO_LIQUIDITY_SIDE,
            self.clock.timestamp_ns(),
        )


class WardenExecutionClientFactory(ExecutionClientFactory):
    @staticmethod
    def create(
        *, name: str, config: ExecutionClientConfig, cache: Any, clock: Any, trader_id: Any
    ) -> WardenExecutionClient:
        assert isinstance(config, WardenExecConfig)
        return WardenExecutionClient(
            name=name, config=config, cache=cache, clock=clock, trader_id=trader_id
        )
