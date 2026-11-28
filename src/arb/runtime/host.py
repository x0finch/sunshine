from __future__ import annotations

import queue
from collections.abc import Callable
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from functools import wraps
from typing import Any, cast

from nautilus_trader.adapters.okx import OKX_VENUE
from nautilus_trader.common import TimeEvent
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import (
    ClientOrderId,
    InstrumentId,
    OptionKind,
    OrderSide,
    TimeInForce,
)
from nautilus_trader.trading import Strategy

from arb.control.types import Action, Status
from arb.core import types as t
from arb.core.cycle import DailyCycle
from arb.core.ports import Events, FillRecord, Store, TradingState
from arb.obs import zh
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox
from arb.risk.monitor import RiskMonitor
from arb.runtime import watchdog
from arb.runtime.poller import VenuePoller

CLOCK_TIMER = "arb-clock"
SAMPLE_TIMER = "arb-sample"
ALIVE_TIMER = "arb-alive"
ALIVE_INTERVAL = timedelta(minutes=5)


class HostConfig(StrategyConfig):
    def __init__(
        self,
        *,
        family: str,
        window_days: int,
        clock_interval_secs: int,
        sample_interval_secs: int,
        reconcile_time: time,
        max_data_age_secs: int,
        alive_url: str | None,
        **_kwargs: Any,
    ) -> None:
        super().__init__()
        self.family = family
        self.window_days = window_days
        self.clock_interval_secs = clock_interval_secs
        self.sample_interval_secs = sample_interval_secs
        self.reconcile_time = reconcile_time
        self.max_data_age_secs = max_data_age_secs
        self.alive_url = alive_url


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
        self._family = config.family
        self._window_days = config.window_days
        self._clock_interval = timedelta(seconds=config.clock_interval_secs)
        self._sample_interval = timedelta(seconds=config.sample_interval_secs)
        self._reconcile_time = config.reconcile_time
        self._max_data_age_secs = config.max_data_age_secs
        self._stale_alerted = False
        self._alive_url = config.alive_url
        self._index_id = InstrumentId.from_str(f"{config.family}-SWAP.{OKX_VENUE}")
        self._contracts: dict[str, t.OptionContract] = {}
        self._index_ts: datetime | None = None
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
    ) -> None:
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
        self.clock.set_timer(CLOCK_TIMER, self._clock_interval, callback=self._on_clock)
        self.clock.set_timer(SAMPLE_TIMER, self._sample_interval, callback=self._on_sample)
        self.clock.set_timer(
            ALIVE_TIMER, ALIVE_INTERVAL, callback=self._on_alive, fire_immediately=True
        )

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
        account = self._poller.account()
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
        account = self._poller.account()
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
        chain = self._poller.chain()
        feeds = [ts for ts in (self._index_ts, chain.ts if chain else None) if ts is not None]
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

    # -- market data -----------------------------------------------------------------

    def on_index_price(self, index: Any) -> None:
        self._index_ts = _dt(index.ts_event)

    # -- MarketView / RiskView -------------------------------------------------------

    def history(self) -> list[t.DailyPrice]:
        return self._poller.history()

    def equity(self) -> Decimal | None:
        account = self._poller.account()
        return account.equity if account else None

    def margin_ratio(self) -> Decimal | None:
        account = self._poller.account()
        return account.margin_ratio if account else None

    def unrealized_pnl(self) -> Decimal | None:
        account = self._poller.account()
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
        chain = self._poller.chain()
        contract = self.contract(instrument_id)
        if chain is None or contract is None:
            return None
        row = chain.rows.get(instrument_id.removesuffix(f".{OKX_VENUE}"))
        if row is None:
            return None
        # A chain snapshot is the venue's state at fetch time, so the fetch time is the
        # honest age for the book and the greeks alike.
        return t.OptionQuote(
            contract=contract,
            bid=row.bid if row.bid and row.bid > 0 else None,
            ask=row.ask if row.ask and row.ask > 0 else None,
            delta=row.delta,
            mark=row.mark,
            ts=chain.ts,
            greeks_ts=chain.ts,
        )

    def quotes(self) -> list[t.OptionQuote]:
        """Contracts inside the selection window; the rest of the chain is noise."""
        chain = self._poller.chain()
        if chain is None:
            return []
        now = self._now()
        horizon = now + timedelta(days=self._window_days)
        result = []
        for symbol in chain.rows:
            quote = self.quote(f"{symbol}.{OKX_VENUE}")
            if quote is None:
                continue
            expiry = quote.contract.expiry
            if now < expiry <= horizon:
                result.append(quote)
        return result

    def _venue_positions(self) -> list[t.Position] | None:
        account = self._poller.account()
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
        total = Decimal(0)
        for order in self.cache.orders_open(venue=OKX_VENUE, strategy_id=self.strategy_id):
            if order.side == OrderSide.SELL:
                total += Decimal(str(order.leaves_qty))
        return total

    # -- Broker ----------------------------------------------------------------------

    def submit_limit(self, intent: t.OrderIntent) -> str:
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

    def cancel(self, order_id: str) -> None:
        self.cancel_order(ClientOrderId(order_id))

    def cancel_all(self) -> None:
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
        assert self._cycle is not None and self._store is not None and self._events is not None
        now = self._now()
        contracts = Decimal(str(event.last_qty))
        fee = Decimal(str(event.commission.as_decimal())) if event.commission else Decimal(0)
        fill = FillRecord(
            order_id=str(event.client_order_id),
            instrument_id=str(event.instrument_id),
            side="SELL" if event.order_side == OrderSide.SELL else "BUY",
            contracts=contracts,
            price=Decimal(str(event.last_px)),
            fee=fee,
            ts=_dt(event.ts_event),
        )
        self._store.record_fill(fill)
        self._events.fill(fill)
        self._cycle.on_order_filled(fill.order_id, contracts, now)

    @guarded
    def on_order_canceled(self, event: Any) -> None:
        assert self._cycle is not None
        self._cycle.on_order_canceled(str(event.client_order_id), self._now())

    def on_order_expired(self, event: Any) -> None:
        self.on_order_canceled(event)

    @guarded
    def on_order_rejected(self, event: Any) -> None:
        assert self._cycle is not None
        self._cycle.on_order_rejected(str(event.client_order_id), str(event.reason), self._now())

    def on_order_denied(self, event: Any) -> None:
        self.on_order_rejected(event)

    @guarded
    def on_order_cancel_rejected(self, event: Any) -> None:
        assert self._cycle is not None
        self._cycle.on_cancel_rejected(str(event.client_order_id))
