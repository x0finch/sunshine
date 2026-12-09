from __future__ import annotations

import queue
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from functools import wraps
from typing import Any, cast

from nautilus_trader.adapters.okx import OKX_VENUE
from nautilus_trader.common import TimeEvent
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import (
    ClientOrderId,
    GreeksConvention,
    InstrumentId,
    OptionKind,
    OrderSide,
    TimeInForce,
)
from nautilus_trader.trading import Strategy

from arb.config import CONFIG_DIR, load_risk, load_strategy
from arb.control.types import Action, Status
from arb.core import types as t
from arb.core.cycle import DailyCycle, Phase
from arb.core.decision import StrategyParams
from arb.core.ports import Events, FillRecord, Store, TradingState
from arb.core.quote_board import QuoteBoard
from arb.core.watchlist import watchlist
from arb.items.broker import SignerBroker
from arb.items.pump import Fill, ReceiptPump
from arb.obs import zh
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox
from arb.risk.monitor import RiskMonitor
from arb.runtime import settlement_index, shared, watchdog
from arb.runtime.okx_rest import AccountSnapshot
from arb.runtime.poller import VenuePoller

CLOCK_TIMER = "arb-clock"
SAMPLE_TIMER = "arb-sample"
ALIVE_TIMER = "arb-alive"
ALIVE_INTERVAL = timedelta(minutes=5)
RECEIPT_TIMER = "arb-receipts"
RECEIPT_INTERVAL = timedelta(seconds=2)
# A newly subscribed contract needs a moment before its book, mark and delta have all
# arrived; deciding on a half-filled picture would pick the wrong strike.
WATCH_WARMUP = timedelta(seconds=20)
# A venue snapshot older than a few polls no longer overrides the streams.
SNAPSHOT_MAX_AGE = timedelta(seconds=20)


class HostConfig(StrategyConfig):
    def __init__(
        self,
        *,
        settings_file: str,
        risk_file: str,
        watch_strikes_per_side: int,
        simulated: bool = False,
        **_kwargs: Any,
    ) -> None:
        super().__init__()
        self.settings_file = settings_file
        self.risk_file = risk_file
        self.watch_strikes_per_side = watch_strikes_per_side
        # Only a real boolean: a string from a careless YAML would be truthy.
        self.simulated = simulated is True


def guarded[**P](method: Callable[P, None]) -> Callable[P, None]:
    """Turn any unexpected error in a callback into a halt instead of a silent failure.

    After an unknown fault the in-flight state cannot be trusted, so trading stops and
    working orders are pulled until a human has looked.
    """

    @wraps(method)
    def wrapper(*args: P.args, **kwargs: P.kwargs) -> None:
        host = cast("OptionSellerHost", args[0])
        try:
            method(*args, **kwargs)
        except Exception as exc:
            host.log.error(f"uncaught error in {method.__name__}: {exc!r}")
            host.halt_on_fault(f"uncaught {type(exc).__name__} in {method.__name__}")

    return wrapper


def _dt(ts_ns: int) -> datetime:
    return datetime.fromtimestamp(ts_ns / 1e9, UTC)


class OptionSellerHost(Strategy):
    """The framework-facing shell: feeds market data in and carries approved orders out.

    It holds no trading rules. The daily cycle decides, the risk layer approves, and this
    class only implements their ports (`MarketView`, `RiskView`, `Broker`) on top of the
    NautilusTrader cache and the venue poller.
    """

    # The framework constructs the native half from `config` alone, so collaborators
    # arrive through `bind`, never the constructor.
    def __init__(self, config: HostConfig) -> None:
        super().__init__(config)
        settings = load_strategy(CONFIG_DIR / config.settings_file)
        risk = load_risk(CONFIG_DIR / config.risk_file)
        self._family = settings.family
        self._watch_strikes_per_side = config.watch_strikes_per_side
        self._simulated = config.simulated
        self._clock_interval = timedelta(seconds=settings.clock_interval_secs)
        self._sample_interval = timedelta(seconds=risk.sample_interval_secs)
        self._reconcile_time = risk.reconcile_time
        self._max_data_age_secs = risk.limits.max_data_age_secs
        self._stale_alerted = False
        self._alive_url: str | None = None
        self._index_id = InstrumentId.from_str(f"{self._family}-SWAP.{OKX_VENUE}")
        self._contracts: dict[str, t.OptionContract] = {}
        self._index_ts: datetime | None = None
        self._params: Callable[[], StrategyParams]
        # Live feeds for the watched contracts only, keyed by instrument id.
        self._watched: set[str] = set()
        self._watch_changed_at: datetime | None = None
        self._watch_failed = False
        self._board = QuoteBoard(SNAPSHOT_MAX_AGE)
        self._reconciled_on: date | None = None
        self._poller: VenuePoller
        self._metrics: Metrics
        self._cycle: DailyCycle | None = None
        self._dry_run = False
        self._control_name = ""
        # Written by the trading thread, read by the control thread.
        self.status: Status | None = None
        self.actions: queue.Queue[Action] = queue.Queue()
        self._monitor: RiskMonitor | None = None
        self._store: Store | None = None
        self._events: Events | None = None
        self._outbox: Outbox | None = None
        # With a signing machine, orders leave as signed items and come back as receipts.
        self._signer: SignerBroker | None = None
        self._pump = ReceiptPump()
        # The framework builds this object from configuration, so it asks for its
        # collaborators instead of being handed them.
        shared.wire(self, settings, risk)

    def bind(
        self,
        poller: VenuePoller,
        metrics: Metrics,
        cycle: DailyCycle,
        monitor: RiskMonitor,
        store: Store,
        events: Events,
        outbox: Outbox,
        dry_run: bool,
        control_name: str,
        params: Callable[[], StrategyParams],
        alive_url: str | None,
        signer: SignerBroker | None = None,
    ) -> None:
        self._signer = signer
        self._alive_url = alive_url
        self._params = params
        self._poller = poller
        self._metrics = metrics
        self._cycle = cycle
        self._monitor = monitor
        self._store = store
        self._events = events
        self._outbox = outbox
        self._dry_run = dry_run
        self._control_name = control_name

    def _now(self) -> datetime:
        now: datetime = self.clock.utc_now()
        return now

    # -- lifecycle -------------------------------------------------------------------

    def on_start(self) -> None:
        assert self._monitor is not None
        # Risk state is restored before anything can trade.
        state = self._monitor.restore()
        self._metrics.set_state(state)
        self.subscribe_index_prices(self._index_id)
        self._refresh_watchlist(self._now())
        self.clock.set_timer(CLOCK_TIMER, self._clock_interval, callback=self._on_clock)
        self.clock.set_timer(SAMPLE_TIMER, self._sample_interval, callback=self._on_sample)
        self.clock.set_timer(
            ALIVE_TIMER, ALIVE_INTERVAL, callback=self._on_alive, fire_immediately=True
        )
        if self._signer is not None:
            self.clock.set_timer(RECEIPT_TIMER, RECEIPT_INTERVAL, callback=self._on_receipts)

    def on_stop(self) -> None:
        watchdog.arm(watchdog.SHUTDOWN_SECS)
        # Working orders are pulled; open positions are deliberately left alone.
        self.cancel_all()
        if self._cycle is not None:
            self._cycle.on_stop()

    @guarded
    def _on_clock(self, _event: TimeEvent) -> None:
        # First thing on every tick: a tick that never comes, or never returns, trips it.
        watchdog.arm(watchdog.STALL_SECS)
        assert self._cycle is not None and self._monitor is not None
        now = self._now()
        self._refresh_watchlist(now)
        self._run_operator_actions(now)
        self._cycle.on_clock(now)
        self._reconcile_if_due(now)
        self._publish_status(now)
        self._update_metrics(now)

    @guarded
    def _on_sample(self, _event: TimeEvent) -> None:
        assert self._monitor is not None
        self._monitor.sample(self._now())

    def _run_operator_actions(self, now: datetime) -> None:
        """Carry out requests queued by the control thread, here on the trading thread."""
        assert self._cycle is not None and self._monitor is not None
        while True:
            try:
                action = self.actions.get_nowait()
            except queue.Empty:
                return
            if action.kind == "halt":
                self._monitor.halt(TradingState.HALTED, "operator halt", now)
            elif action.kind == "close":
                self._cycle.emergency_close(now, "operator request")

    def _publish_status(self, now: datetime) -> None:
        assert self._store is not None
        account = self._account()
        position = self.position()
        held = None
        notes: tuple[str, ...] = ()
        if position is not None:
            contract = position.contract
            symbol = contract.instrument_id.removesuffix(f".{OKX_VENUE}")
            expiry = zh.describe_expiry(contract.expiry, now)
            held = f"{position.contracts.normalize():f} 张 <code>{symbol}</code> · {expiry}"
            index = self.cache.index_price(self._index_id)
            notes = tuple(
                zh.describe_short_option(
                    contract.kind is t.OptionKind.PUT,
                    contract.strike,
                    Decimal(str(index.value)) if index is not None else None,
                    position.contracts,
                    contract.multiplier,
                    account.equity if account else None,
                )
            )
        self.status = Status(
            ts=now,
            equity=account.equity if account else None,
            margin_ratio=account.margin_ratio if account else None,
            positions={self._control_name: held} if held else {},
            notes={self._control_name: notes} if held else {},
            trading_state=self._store.get_trading_state()[0].value,
            dry_run=self._dry_run,
        )

    def halt_on_fault(self, reason: str) -> None:
        if self._monitor is None:
            return
        try:
            self._monitor.halt(TradingState.HALTED, reason, self._now())
        except Exception as exc:
            self.log.error(f"halt failed: {exc!r}")

    def emergency_close(self, reason: str, now: datetime) -> None:
        if self._cycle is not None:
            self._cycle.emergency_close(now, reason)

    def _on_alive(self, _event: TimeEvent) -> None:
        if self._outbox is not None:
            self._outbox.ping(self._alive_url)

    def _reconcile_if_due(self, now: datetime) -> None:
        assert self._monitor is not None
        if self._reconciled_on == now.date() or now.time() < self._reconcile_time:
            return
        venue = self._venue_positions()
        if venue is None:
            return
        self._reconciled_on = now.date()
        self._monitor.reconcile(venue, self._cache_positions(now), now)

    def _update_metrics(self, now: datetime) -> None:
        m = self._metrics
        account = self._account()
        if account is not None:
            if account.equity is not None:
                m.equity.set(float(account.equity))
            if account.margin_ratio is not None:
                m.margin_ratio.set(float(account.margin_ratio))
        position = self.position()
        m.position_contracts.set(float(position.contracts) if position else 0.0)
        held = self.quote(position.contract.instrument_id) if position else None
        delta = held.delta if held else None
        m.position_delta.set(float(delta * position.contracts) if position and delta else 0.0)
        index = self.cache.index_price(self._index_id)
        if index is not None:
            m.index_price.set(float(index.value))
        # With a position, its own feed is the one that must not go quiet.
        marks = (
            self._board.mark_ts(position.contract.instrument_id)
            if position
            else self._board.newest_mark_ts()
        )
        feeds = [ts for ts in (self._index_ts, marks) if ts is not None]
        if not feeds:
            return
        staleness = max((now - ts).total_seconds() for ts in feeds)
        m.staleness.set(staleness)
        stale = staleness > self._max_data_age_secs
        if stale and not self._stale_alerted and self._events is not None:
            self._events.alert(f"market data is {staleness:.0f}s old")
        self._stale_alerted = stale

    # -- instruments and subscriptions -----------------------------------------------

    def _contract(self, instrument: Any) -> t.OptionContract | None:
        instrument_id = str(instrument.id)
        known = self._contracts.get(instrument_id)
        if known is not None:
            return known
        if type(instrument).__name__ != "CryptoOption":
            return None
        symbol = str(instrument.raw_symbol)
        expiry: datetime = instrument.expiration_utc
        contract = t.OptionContract(
            instrument_id=instrument_id,
            family="-".join(symbol.split("-")[:2]),
            kind=t.OptionKind.PUT
            if instrument.option_kind == OptionKind.PUT
            else t.OptionKind.CALL,
            strike=Decimal(str(instrument.strike_price)),
            expiry=expiry.astimezone(UTC),
            multiplier=Decimal(str(instrument.multiplier)),
            lot_size=Decimal(str(instrument.lot_size or instrument.size_increment)),
            min_quantity=Decimal(str(instrument.min_quantity or instrument.size_increment)),
            price_tick=Decimal(str(instrument.price_increment)),
        )
        self._contracts[instrument_id] = contract
        return contract

    def _watch_centre(self) -> Decimal | None:
        """Where the next strike will be chosen: the moving average, else the index."""
        history = self._poller.history()
        if history:
            return sum((p.price for p in history), Decimal(0)) / len(history)
        index = self.cache.index_price(self._index_id)
        return Decimal(str(index.value)) if index is not None else None

    def _focus(self) -> list[str]:
        """Contracts money depends on right now: held, or with an order being worked."""
        account = self._account()
        focus = [f"{symbol}.{OKX_VENUE}" for symbol in account.positions] if account else []
        working = self._cycle.working_contract if self._cycle is not None else None
        if working is not None and working not in focus:
            focus.append(working)
        return focus

    def _refresh_watchlist(self, now: datetime) -> None:
        # A feed problem must never stop the tick: operator actions, the close chaser
        # and the risk checks all run after this.
        try:
            self._update_watchlist(now)
            self._watch_failed = False
        except Exception as error:
            if not self._watch_failed and self._events is not None:
                self._events.alert(f"watchlist refresh failed: {type(error).__name__}")
            self._watch_failed = True

    def _update_watchlist(self, now: datetime) -> None:
        focus = self._focus()
        if not self._simulated:
            self._poller.set_focus(frozenset(i.removesuffix(f".{OKX_VENUE}") for i in focus))
            self._board.set_snapshots(
                {f"{s}.{OKX_VENUE}": q for s, q in self._poller.snapshots().items()}
            )
        centre = self._watch_centre()
        wanted = set(focus)
        if centre is not None:
            params = self._params()
            contracts = [
                contract
                for instrument in self.cache.instruments(venue=OKX_VENUE)
                if (contract := self._contract(instrument)) is not None
            ]
            wanted = watchlist(
                contracts,
                self._family,
                centre,
                now.date(),
                params.min_days,
                params.max_days,
                params.target_days,
                self._watch_strikes_per_side,
                focus,
            )
        if self._cycle is not None and self._cycle.phase is not Phase.IDLE:
            # A decision in progress froze its parameters; its feeds stay until it ends.
            wanted |= self._watched
        added = [InstrumentId.from_str(i) for i in sorted(wanted - self._watched)]
        dropped = sorted(self._watched - wanted)
        if added:
            self.subscribe_quotes(added)
            self.subscribe_mark_prices(added)
            self.subscribe_option_greeks(added)
            self._watch_changed_at = now
        if dropped:
            ids = [InstrumentId.from_str(i) for i in dropped]
            self.unsubscribe_quotes(ids)
            self.unsubscribe_mark_prices(ids)
            self.unsubscribe_option_greeks(ids)
            self._board.drop(dropped)
        if added or dropped:
            self.log.info(f"watching {len(wanted)} contracts (+{len(added)} -{len(dropped)})")
        self._watched = wanted

    # -- market data -----------------------------------------------------------------

    def on_index_price(self, index: Any) -> None:
        self._index_ts = _dt(index.ts_event)
        if self._simulated:
            settlement_index.relay(index)

    def on_quote(self, quote: Any) -> None:
        bid = Decimal(str(quote.bid_price)) if quote.bid_size.as_double() > 0 else None
        ask = Decimal(str(quote.ask_price)) if quote.ask_size.as_double() > 0 else None
        self._board.on_book(str(quote.instrument_id), bid, ask, _dt(quote.ts_event))

    def on_mark_price(self, mark: Any) -> None:
        self._board.on_mark(str(mark.instrument_id), Decimal(str(mark.value)), _dt(mark.ts_event))

    def on_option_greeks(self, greeks: Any) -> None:
        # The venue publishes two deltas per contract; the Black-Scholes one is the
        # share of the underlying the option behaves like.
        if greeks.convention != GreeksConvention.BLACK_SCHOLES:
            return
        self._board.on_delta(
            str(greeks.instrument_id), Decimal(str(greeks.delta)), _dt(greeks.ts_event)
        )

    def _account(self) -> AccountSnapshot | None:
        if not self._simulated:
            return self._poller.account()
        return self._simulated_account()

    def _simulated_account(self) -> AccountSnapshot | None:
        """The framework's simulated account, in the shape the venue's REST account has.

        Equity and floating profit are the portfolio's own: balance plus open positions
        at their mark.
        """
        if self.portfolio.account(venue=OKX_VENUE) is None:
            return None
        now = self._now()
        coin = self._family.split("-")[0]

        def in_coin(amounts: dict[Any, Any]) -> Decimal:
            return sum((m.as_decimal() for c, m in amounts.items() if c.code == coin), Decimal(0))

        positions: dict[str, Decimal] = {}
        for position in self.cache.positions_open(venue=OKX_VENUE):
            instrument_id = str(position.instrument_id)
            contract = self.contract(instrument_id)
            if contract is None or contract.expiry <= now:
                continue
            positions[instrument_id.removesuffix(f".{OKX_VENUE}")] = Decimal(
                str(position.signed_qty)
            )
        return AccountSnapshot(
            now,
            in_coin(self.portfolio.equity(OKX_VENUE)),
            None,
            positions,
            in_coin(self.portfolio.unrealized_pnls(OKX_VENUE)),
        )

    # -- MarketView / RiskView -------------------------------------------------------

    def history(self) -> list[t.DailyPrice]:
        return self._poller.history()

    def equity(self) -> Decimal | None:
        account = self._account()
        return account.equity if account else None

    def margin_ratio(self) -> Decimal | None:
        account = self._account()
        return account.margin_ratio if account else None

    def unrealized_pnl(self) -> Decimal | None:
        account = self._account()
        return account.unrealized if account else None

    def index_ts(self) -> datetime | None:
        return self._index_ts

    def contract(self, instrument_id: str) -> t.OptionContract | None:
        known = self._contracts.get(instrument_id)
        if known is not None:
            return known
        instrument = self.cache.instrument(InstrumentId.from_str(instrument_id))
        return self._contract(instrument) if instrument is not None else None

    def quote(self, instrument_id: str) -> t.OptionQuote | None:
        contract = self.contract(instrument_id)
        return self._board.quote(contract, self._now()) if contract is not None else None

    def quotes(self) -> list[t.OptionQuote]:
        """The watched contracts that have not expired; empty until their feeds are in."""
        now = self._now()
        changed = self._watch_changed_at
        if changed is not None and now - changed < WATCH_WARMUP:
            return []
        if not self._board.has_marks(self._watched):
            return []
        result = []
        for instrument_id in self._watched:
            quote = self.quote(instrument_id)
            if quote is not None and quote.contract.expiry > now:
                result.append(quote)
        return result

    def _venue_positions(self) -> list[t.Position] | None:
        account = self._account()
        if account is None:
            return None
        positions = []
        for symbol, contracts in account.positions.items():
            contract = self.contract(f"{symbol}.{OKX_VENUE}")
            if contract is None:
                # An unknown instrument must surface as a mismatch, never be dropped.
                raise RuntimeError(f"venue position in unknown instrument {symbol}")
            positions.append(t.Position(contract, contracts))
        return positions

    def _cache_positions(self, now: datetime) -> list[t.Position]:
        positions = []
        for position in self.cache.positions_open(venue=OKX_VENUE):
            contract = self.contract(str(position.instrument_id))
            # The framework raises no event at option expiry, so a settled position
            # lingers in the cache until the next reconciliation.
            if contract is None or contract.expiry <= now:
                continue
            positions.append(t.Position(contract, Decimal(str(position.signed_qty))))
        return positions

    def position(self) -> t.Position | None:
        """The venue's view: it is the final word on what is held."""
        venue = self._venue_positions() or []
        live = [p for p in venue if p.contracts != 0]
        if len(live) > 1:
            raise RuntimeError("more than one option position is open")
        return live[0] if live else None

    def positions(self) -> list[t.Position]:
        """For risk checks: per contract, whichever source shows the larger short."""
        merged: dict[str, t.Position] = {}
        for position in [*(self._venue_positions() or []), *self._cache_positions(self._now())]:
            key = position.contract.instrument_id
            if key not in merged or position.contracts < merged[key].contracts:
                merged[key] = position
        return list(merged.values())

    def working_sell_contracts(self) -> Decimal:
        if self._signer is not None:
            return self._signer.working_sell_contracts()
        total = Decimal(0)
        for order in self.cache.orders_open(venue=OKX_VENUE, strategy_id=self.strategy_id):
            if order.side == OrderSide.SELL:
                total += Decimal(str(order.leaves_qty))
        return total

    # -- Broker ----------------------------------------------------------------------

    def submit_limit(self, intent: t.OrderIntent) -> str:
        if self._signer is not None:
            item = self._signer.submit_limit(intent)
            self._pump.watch(item)
            return item
        instrument = self.cache.instrument(InstrumentId.from_str(intent.contract.instrument_id))
        if instrument is None:
            raise RuntimeError(f"{intent.contract.instrument_id} is not loaded")
        order = self.order_factory.limit(
            instrument_id=instrument.id,
            order_side=OrderSide.SELL if intent.side is t.Side.SELL else OrderSide.BUY,
            quantity=instrument.make_qty(float(intent.contracts), round_down=True),
            price=instrument.make_price(float(intent.limit_price)),
            time_in_force=TimeInForce.GTC,
        )
        self.submit_order(order)
        return str(order.client_order_id)

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        if self._signer is not None:
            self._signer.cancel(order_id, request_id)
            return
        self.cancel_order(ClientOrderId(order_id))

    def cancel_all(self) -> None:
        if self._signer is not None:
            self._signer.cancel_all()
            return
        for order in self.cache.orders_open(venue=OKX_VENUE, strategy_id=self.strategy_id):
            self.cancel_order(order.client_order_id)

    def set_trading_state(self, state: TradingState) -> None:
        # The pinned framework version has no Python call to move its own risk engine
        # between ACTIVE, REDUCING and HALTED. The risk gate enforces the state instead.
        self._metrics.set_state(state)
        if state is TradingState.ACTIVE:
            self.log.info("trading state is ACTIVE")
        else:
            self.log.warning(f"trading state is {state.value}")

    # -- order events ----------------------------------------------------------------

    @guarded
    def on_order_filled(self, event: Any) -> None:
        if self._signer is not None:
            # Orders the signer placed reach the cycle through receipts alone.
            return
        fee = Decimal(str(event.commission.as_decimal())) if event.commission else Decimal(0)
        self._record_fill(
            FillRecord(
                order_id=str(event.client_order_id),
                instrument_id=str(event.instrument_id),
                side="SELL" if event.order_side == OrderSide.SELL else "BUY",
                contracts=Decimal(str(event.last_qty)),
                price=Decimal(str(event.last_px)),
                fee=fee,
                ts=_dt(event.ts_event),
            )
        )

    def _record_fill(self, fill: FillRecord) -> None:
        assert self._cycle is not None and self._store is not None and self._events is not None
        self._store.record_fill(fill)
        self._events.fill(fill)
        self._cycle.on_order_filled(fill.order_id, fill.contracts, self._now())

    @guarded
    def _on_receipts(self, _event: TimeEvent) -> None:
        assert self._signer is not None
        # A chain that does not verify raises here, and `guarded` halts trading.
        self._pump.poll(self._signer.refresh(), _ReceiptEvents(self))

    # -- receipt events (signer orders) -----------------------------------------------

    def receipt_filled(self, fill: Fill) -> None:
        assert self._signer is not None
        sent = self._signer.order(fill.order_id)
        if sent is None:
            raise RuntimeError(f"a fill for {fill.order_id}, which this process did not send")
        # Receipts carry no fee; the venue poller's account figures include it.
        self._record_fill(
            FillRecord(
                order_id=fill.order_id,
                instrument_id=sent.instrument,
                side=sent.side.upper(),
                contracts=fill.contracts,
                price=fill.price,
                fee=Decimal(0),
                ts=self._now(),
            )
        )

    def receipt_canceled(self, order_id: str) -> None:
        assert self._cycle is not None
        self._cycle.on_order_canceled(order_id, self._now())

    def receipt_rejected(self, order_id: str, reason: str) -> None:
        assert self._cycle is not None
        self._cycle.on_order_rejected(order_id, reason, self._now())

    @guarded
    def on_order_canceled(self, event: Any) -> None:
        assert self._cycle is not None
        if self._signer is not None:
            return
        self._cycle.on_order_canceled(str(event.client_order_id), self._now())

    def on_order_expired(self, event: Any) -> None:
        self.on_order_canceled(event)

    @guarded
    def on_order_rejected(self, event: Any) -> None:
        assert self._cycle is not None
        if self._signer is not None:
            return
        self._cycle.on_order_rejected(str(event.client_order_id), str(event.reason), self._now())

    def on_order_denied(self, event: Any) -> None:
        self.on_order_rejected(event)

    @guarded
    def on_order_cancel_rejected(self, event: Any) -> None:
        assert self._cycle is not None
        if self._signer is not None:
            return
        self._cycle.on_cancel_rejected(str(event.client_order_id))


class _ReceiptEvents:
    def __init__(self, host: OptionSellerHost) -> None:
        self._host = host

    def filled(self, fill: Fill) -> None:
        self._host.receipt_filled(fill)

    def canceled(self, order_id: str) -> None:
        self._host.receipt_canceled(order_id)

    def rejected(self, order_id: str, reason: str) -> None:
        self._host.receipt_rejected(order_id, reason)
