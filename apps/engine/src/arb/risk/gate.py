from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal

from arb.core.ports import RiskView, Store, TradingState
from arb.core.types import Intent, OrderIntent
from arb.risk.limits import RiskLimits, within_caps


@dataclass(frozen=True, slots=True)
class Rejection:
    rule: str
    detail: str


class RiskGate:
    """Pre-trade checks. Reads its own data and trusts nothing computed by a strategy."""

    def __init__(
        self,
        limits: RiskLimits,
        view: RiskView,
        store: Store,
        trading_enabled: Callable[[], bool],
    ) -> None:
        self._limits = limits
        # The risk file's values: what a human sets on the parameter page never passes them.
        self._caps = limits
        self._view = view
        self._store = store
        self._trading_enabled = trading_enabled

    def set_limits(self, values: Mapping[str, Decimal]) -> None:
        """The values set on the parameter page; each applies only below its cap."""
        self._limits = within_caps(self._caps, values)

    def check(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        for rule in (
            self._kill_switch,
            self._trading_state,
            self._instrument,
            self._action,
            self._frequency,
            self._freshness,
            self._price,
            self._single_position,
            self._leverage,
        ):
            rejection = rule(intent, now)
            if rejection is not None:
                return rejection
        return None

    def _kill_switch(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        if not self._trading_enabled():
            return Rejection("kill_switch", "TRADING_ENABLED is not true")
        return None

    def _trading_state(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        state, reason = self._store.get_trading_state()
        if state is TradingState.HALTED:
            if intent.emergency and intent.intent is Intent.BUY_CLOSE:
                return None
            return Rejection("trading_state", f"HALTED: {reason}")
        if state is TradingState.REDUCING and intent.intent is not Intent.BUY_CLOSE:
            return Rejection("trading_state", f"REDUCING: {reason}")
        return None

    def _instrument(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        instrument_id = intent.contract.instrument_id
        if not instrument_id.endswith(f".{self._limits.venue}"):
            return Rejection("instrument", f"{instrument_id} is not on {self._limits.venue}")
        contract = self._view.contract(instrument_id)
        if contract is None:
            return Rejection("instrument", f"{instrument_id} is not a known option")
        if contract.family not in self._limits.allowed_families:
            return Rejection("instrument", f"family {contract.family} is not allowed")
        return None

    def _action(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        if intent.contracts <= 0 or intent.limit_price <= 0:
            return Rejection("action", "quantity and price must be positive")
        if intent.intent is Intent.SELL_OPEN:
            return None
        if intent.intent is Intent.BUY_CLOSE:
            short = self._short_contracts(intent.contract.instrument_id)
            if intent.contracts > short:
                return Rejection("action", f"buy {intent.contracts} exceeds short {short}")
            return None
        return Rejection("action", f"{intent.intent} is not allowed")

    def _frequency(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        # A close only reduces: no daily cap, however low it is set, may keep it back.
        if intent.intent is not Intent.SELL_OPEN:
            return None
        day = now.astimezone(UTC).date()
        if self._store.count_opens(day) >= self._limits.max_orders_per_day:
            return Rejection("frequency", "daily order cap reached")
        cycles = self._store.open_cycles(day)
        if intent.cycle_id not in cycles and len(cycles) >= self._limits.max_open_cycles_per_day:
            return Rejection("frequency", "daily open cap reached")
        return None

    def _freshness(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        limit = self._limits.max_data_age_secs
        quote = self._view.quote(intent.contract.instrument_id)
        sources = {
            "index": self._view.index_ts(),
            "quote": quote.ts if quote is not None else None,
        }
        # No rule reads the delta; it is only recorded with an open. Buying back a short
        # must never wait on it.
        if intent.intent is Intent.SELL_OPEN:
            sources["greeks"] = quote.greeks_ts if quote is not None else None
        for name, ts in sources.items():
            if ts is None:
                return Rejection("freshness", f"{name} is missing")
            age = (now - ts).total_seconds()
            if age > limit:
                return Rejection("freshness", f"{name} is {age:.0f}s old")
        return None

    def _price(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        quote = self._view.quote(intent.contract.instrument_id)
        if quote is None or quote.mark is None or quote.mark <= 0:
            return Rejection("price", "mark price is missing")
        if intent.intent is Intent.SELL_OPEN:
            floor = quote.mark * (1 - self._limits.max_sell_discount_to_mark)
            if intent.limit_price < floor:
                return Rejection("price", f"sell {intent.limit_price} below floor {floor}")
            return None
        # The risk file's cap, not a value lowered on the parameter page: a lowering may only
        # tighten opening, never keep a close from buying back.
        ceiling = quote.mark * (1 + self._caps.max_buy_premium_to_mark)
        if intent.limit_price > ceiling:
            return Rejection("price", f"buy {intent.limit_price} above ceiling {ceiling}")
        return None

    def _single_position(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        if intent.intent is not Intent.SELL_OPEN:
            return None
        others = [
            p.contract.instrument_id
            for p in self._view.positions()
            if p.contracts != 0 and p.contract.instrument_id != intent.contract.instrument_id
        ]
        if others:
            return Rejection("single_position", f"already holding {others[0]}")
        return None

    def _leverage(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        if intent.intent is not Intent.SELL_OPEN:
            return None
        equity = self._view.equity()
        if equity is None or equity <= 0:
            return Rejection("leverage", "account equity is missing")
        contract = self._view.contract(intent.contract.instrument_id)
        if contract is None:
            return Rejection("leverage", "contract terms are missing")
        short = self._short_contracts(contract.instrument_id)
        working = self._view.working_sell_contracts()
        after = (short + working + intent.contracts) * contract.multiplier
        cap = equity * self._limits.max_leverage
        if after > cap:
            return Rejection("leverage", f"short notional {after} would exceed {cap}")
        return None

    def _short_contracts(self, instrument_id: str) -> Decimal:
        for position in self._view.positions():
            if position.contract.instrument_id == instrument_id and position.contracts < 0:
                return -position.contracts
        return Decimal(0)
