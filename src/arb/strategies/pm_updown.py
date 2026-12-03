"""Polymarket "Up or Down" short-window markets: buy the side the model says is cheap.

Orchestration only. The model and entry rule are `arb.core.updown`; the limits are
`arb.risk.stake_gate`. Positions are held to resolution, which the venue adapter reports
as an instrument close and the account then settles on its own.
"""

from __future__ import annotations

import json
import logging
import os
from collections import deque
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import yaml
from nautilus_trader.adapters.polymarket import POLYMARKET_VENUE
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import InstrumentId, OrderSide, TimeInForce
from nautilus_trader.trading import Strategy

from arb.config import trading_enabled
from arb.core.tape import PriceTape
from arb.core.updown import (
    Outcome,
    Pick,
    ReferenceParams,
    UpDownParams,
    choose,
    probability_from,
    strike_from,
)
from arb.obs import zh
from arb.risk.stake_gate import StakeGate, StakeLimits
from arb.runtime import shared, watchdog
from arb.runtime.chainlink_feed import ChainlinkFeed

log = logging.getLogger(__name__)

NAME = "pm_updown"
TITLE = "Polymarket BTC 5 分钟涨跌"
OUTCOMES = {"Up": Outcome.UP, "Down": Outcome.DOWN}
NANOS = 1_000_000_000
KEEP_SECS = 3600
RECENT_TRADES = 5


@dataclass(frozen=True, slots=True)
class Settings:
    asset: str
    reference_symbol: str
    params: UpDownParams
    reference: ReferenceParams
    stake: float
    max_slippage: float
    max_quote_age_secs: float
    summary_interval_mins: int


def load_settings(path: Path) -> Settings:
    raw = yaml.safe_load(path.read_text())
    ref = raw["reference"]
    return Settings(
        asset=raw["asset"],
        reference_symbol=raw["reference_symbol"],
        params=UpDownParams(
            window_secs=int(raw["window_secs"]),
            average_secs=int(raw["average_secs"]),
            min_edge=float(raw["min_edge"]),
            # The fee is read from each instrument; this is only a placeholder.
            fee_rate=0.0,
            min_price=float(raw["min_price"]),
            max_price=float(raw["max_price"]),
            earliest_sec=int(raw["earliest_sec"]),
            latest_sec=int(raw["latest_sec"]),
            vol_window_secs=int(raw["vol_window_secs"]),
            vol_step_secs=int(raw["vol_step_secs"]),
        ),
        reference=ReferenceParams(
            lag_secs=int(ref["lag_secs"]),
            min_coverage=float(ref["min_coverage"]),
            max_age_secs=int(ref["max_age_secs"]),
        ),
        stake=float(raw["stake"]),
        max_slippage=float(raw["max_slippage"]),
        max_quote_age_secs=float(raw["max_quote_age_secs"]),
        summary_interval_mins=int(raw["summary_interval_mins"]),
    )


def load_limits(path: Path) -> StakeLimits:
    raw = yaml.safe_load(path.read_text())
    return StakeLimits(
        max_stake=float(raw["max_stake"]),
        max_orders_per_window=int(raw["max_orders_per_window"]),
        max_trades_per_window=int(raw["max_trades_per_window"]),
        max_trades_per_day=int(raw["max_trades_per_day"]),
        max_daily_loss=float(raw["max_daily_loss"]),
        min_balance=float(raw["min_balance"]),
    )


def window_slug(asset: str, window_secs: int, start: int) -> str:
    return f"{asset}-updown-{window_secs // 60}m-{start}"


def taker_fee_rate(info: dict[str, Any]) -> float | None:
    """The instrument's own taker fee rate; None when its schedule is not the known shape."""
    schedule = info.get("fee_schedule")
    if not schedule:
        return 0.0
    if str(schedule.get("exponent")) != "1":
        return None
    return float(schedule["rate"])


class UpDownConfig(StrategyConfig):
    def __init__(
        self,
        *,
        settings_file: str = "strategy.pm_updown.yaml",
        risk_file: str = "risk.pm_updown.yaml",
        **_kwargs: Any,
    ) -> None:
        super().__init__()
        self.settings_file = settings_file
        self.risk_file = risk_file


class UpDownStrategy(Strategy):
    def __init__(self, config: UpDownConfig) -> None:
        super().__init__(config)
        config_dir = Path(os.environ.get("ARB_CONFIG_DIR", "config"))
        self._settings = load_settings(config_dir / config.settings_file)
        self._gate = StakeGate(load_limits(config_dir / config.risk_file), trading_enabled)
        self._tape = PriceTape(keep_secs=self._settings.params.vol_window_secs + 600)
        self._feed = ChainlinkFeed(
            self._tape, self._settings.reference_symbol, on_problem=self._on_feed_problem
        )
        self._window = 0
        self._ids: dict[Outcome, InstrumentId] = {}
        self._strike: float | None = None
        self._working: str | None = None
        # Our own entry orders by client order id, and filled entries by instrument.
        self._sent: dict[str, dict[str, Any]] = {}
        self._held: dict[InstrumentId, dict[str, Any]] = {}
        self._filled: set[str] = set()
        self._trades = self._wins = 0
        self._pnl = self._staked = 0.0
        self._started_at = 0.0
        self._last_refusal = ""
        self._recent: deque[tuple[datetime, str, float]] = deque(maxlen=RECENT_TRADES)

    # -- lifecycle ---------------------------------------------------------------------

    def on_start(self) -> None:
        self._services = shared.services()
        self._feed.start()
        self._started_at = self._now()
        self.clock.set_timer("updown-tick", timedelta(seconds=1), callback=self._on_tick)
        self.clock.set_timer(
            "updown-summary",
            timedelta(minutes=self._settings.summary_interval_mins),
            callback=self._on_summary,
        )
        self._say("started", balance=self._balance(), trading=trading_enabled())

    def on_stop(self) -> None:
        self._feed.close()
        self._say("stopped", trades=self._trades, wins=self._wins, pnl=round(self._pnl, 4))

    def _now(self) -> float:
        return float(self.clock.timestamp_ns()) / NANOS

    def _balance(self) -> float:
        account = self.portfolio.account(venue=POLYMARKET_VENUE)
        if account is None:
            return 0.0
        return sum(float(b.free.as_double()) for b in account.balances().values())

    def _say(self, event: str, **fields: Any) -> None:
        log.info("%s %s", NAME, json.dumps({"event": event, **fields}, default=str))

    # -- the loop ----------------------------------------------------------------------

    def _on_tick(self, _event: Any) -> None:
        watchdog.arm(watchdog.STALL_SECS)
        now = self._now()
        params = self._settings.params
        window = int(now) // params.window_secs * params.window_secs
        if window != self._window:
            self._roll(window)
        metrics = self._services.metrics
        metrics.balance.set(self._balance())
        latest = self._tape.latest()
        if latest is not None:
            metrics.reference_age.labels(NAME).set(now - latest[0])
        self._publish(now, window)
        if len(self._ids) != len(OUTCOMES):
            return
        if self._strike is None:
            self._strike = strike_from(self._tape, window, params, self._settings.reference)
            if self._strike is None:
                return
            self._say("strike", window=window, strike=round(self._strike, 2))
        if self._working is None and not self._held_in(window):
            self._consider(now, window)

    def _publish(self, now: float, window: int) -> None:
        """Hand the status page its text; the bot reads it from another thread."""
        latest = self._tape.latest()
        start = datetime.fromtimestamp(window, UTC)
        self._services.board.publish(
            NAME,
            zh.paper_status(
                TITLE,
                (latest[1], now - latest[0], self._feed.provider) if latest else None,
                self._settings.reference.max_age_secs,
                (start, start + timedelta(seconds=self._settings.params.window_secs)),
                self._strike,
                [
                    (entry["outcome"], entry["shares"], entry["cost"])
                    for entry in self._held.values()
                ],
                self._balance(),
                round((now - self._started_at) / 3600, 1),
                (self._trades, self._wins, self._pnl, self._staked),
                list(self._recent),
                self._last_refusal,
                trading_enabled(),
            ),
        )

    def _roll(self, window: int) -> None:
        if self._ids:
            self.unsubscribe_quotes(list(self._ids.values()))
        self._window, self._strike, self._working, self._last_refusal = window, None, None, ""
        # Orders of windows long resolved are of no further use.
        stale = [i for i, sent in self._sent.items() if sent["window"] < window - KEEP_SECS]
        for order_id in stale:
            del self._sent[order_id]
            self._filled.discard(order_id)
        slug = window_slug(self._settings.asset, self._settings.params.window_secs, window)
        self._ids = {
            OUTCOMES[i.outcome]: i.id
            for i in self.cache.instruments(venue=POLYMARKET_VENUE)
            if i.info.get("market_slug") == slug and i.outcome in OUTCOMES
        }
        if len(self._ids) != len(OUTCOMES):
            self._ids = {}
            self._say("window_skipped", window=window, reason="instruments not loaded")
            return
        self.subscribe_quotes(list(self._ids.values()))

    def _held_in(self, window: int) -> bool:
        return any(entry["window"] == window for entry in self._held.values())

    def _ask(self, outcome: Outcome, now: float) -> tuple[float, float] | None:
        """A fresh ask and its size; None when the side is missing, empty or stale."""
        quote = self.cache.quote(self._ids[outcome])
        if quote is None or now - quote.ts_init / NANOS > self._settings.max_quote_age_secs:
            return None
        size = float(quote.ask_size.as_double())
        return (float(quote.ask_price.as_double()), size) if size > 0 else None

    def _consider(self, now: float, window: int) -> None:
        settings = self._settings
        assert self._strike is not None
        probability = probability_from(
            self._tape, self._strike, window, int(now), settings.params, settings.reference
        )
        if probability is None:
            return
        instrument = self.cache.instrument(self._ids[Outcome.UP])
        rate = taker_fee_rate(instrument.info) if instrument is not None else None
        if rate is None:
            return
        asks = {outcome: self._ask(outcome, now) for outcome in Outcome}
        up, down = asks[Outcome.UP], asks[Outcome.DOWN]
        pick = choose(
            probability,
            up[0] if up else None,
            down[0] if down else None,
            now - window,
            replace(settings.params, fee_rate=rate),
        )
        if pick is not None:
            self._enter(pick, asks[pick.outcome], now, window, probability)

    def _enter(
        self,
        pick: Pick,
        ask: tuple[float, float] | None,
        now: float,
        window: int,
        probability: float,
    ) -> None:
        instrument = self.cache.instrument(self._ids[pick.outcome])
        if instrument is None or ask is None:
            return
        minimum = float(instrument.info.get("min_order_size", 0) or 0)
        shares = max(self._settings.stake / pick.price, minimum)
        if ask[1] < shares:
            return
        ceiling = instrument.max_price
        limit = pick.price + self._settings.max_slippage
        if ceiling is not None:
            limit = min(limit, float(ceiling.as_double()))
        day = datetime.fromtimestamp(now, UTC).date().isoformat()
        refusal = self._gate.check(shares * limit, window, day, self._balance())
        if refusal is not None:
            if refusal != self._last_refusal:
                self._last_refusal = refusal
                self._services.metrics.orders.labels(NAME, "refused").inc()
                self._say("refused", window=window, reason=refusal)
            return
        order = self.order_factory.limit(
            instrument_id=instrument.id,
            order_side=OrderSide.BUY,
            quantity=instrument.make_qty(shares),
            price=instrument.make_price(limit),
            time_in_force=TimeInForce.IOC,
        )
        order_id = str(order.client_order_id)
        self._working = order_id
        self._sent[order_id] = {
            "window": window,
            "day": day,
            "outcome": pick.outcome.value,
            "ask": pick.price,
            "probability": round(pick.probability, 4),
            "edge": round(pick.edge, 4),
            "elapsed": round(now - window, 1),
            "strike": self._strike,
        }
        self._gate.record_order(window)
        self._say(
            "order", id=order_id, shares=round(shares, 4), limit=limit, **self._sent[order_id]
        )
        self.submit_order(order)

    # -- order and position events -----------------------------------------------------

    def on_order_filled(self, event: Any) -> None:
        order_id = str(event.client_order_id)
        sent = self._sent.get(order_id)
        if sent is None:
            # The simulated venue settles a resolved position with an order of its own.
            return
        shares, price = float(event.last_qty.as_double()), float(event.last_px.as_double())
        entry = self._held.setdefault(event.instrument_id, {**sent, "shares": 0.0, "cost": 0.0})
        if not entry["shares"]:
            self._gate.record_trade(sent["window"], sent["day"])
        entry["shares"] += shares
        entry["cost"] += shares * price
        self._services.metrics.staked.labels(NAME).inc(shares * price)
        if order_id not in self._filled:
            self._services.metrics.orders.labels(NAME, "filled").inc()
        self._staked += shares * price
        self._filled.add(order_id)
        self._say(
            "fill", id=order_id, shares=shares, price=price, fee=str(event.commission), **sent
        )
        self._finish(order_id)

    def on_order_canceled(self, event: Any) -> None:
        self._missed(event, "canceled")

    def on_order_expired(self, event: Any) -> None:
        self._missed(event, "expired")

    def on_order_rejected(self, event: Any) -> None:
        self._missed(event, "rejected")

    def on_order_denied(self, event: Any) -> None:
        self._missed(event, "denied")

    def _missed(self, event: Any, outcome: str) -> None:
        order_id = str(event.client_order_id)
        if order_id not in self._sent:
            return
        if order_id not in self._filled:
            self._services.metrics.orders.labels(NAME, outcome).inc()
            self._say("no_fill", id=order_id, outcome=outcome, reason=getattr(event, "reason", ""))
        self._finish(order_id)

    def _finish(self, order_id: str) -> None:
        if self._working == order_id:
            self._working = None

    def on_position_closed(self, event: Any) -> None:
        entry = self._held.pop(event.instrument_id, None)
        if entry is None:
            return
        pnl = float(event.realized_pnl.as_double())
        won = pnl > 0
        self._trades += 1
        self._wins += won
        self._pnl += pnl
        self._gate.record_result(entry["day"], pnl)
        self._recent.appendleft(
            (datetime.fromtimestamp(self._now(), UTC), str(entry["outcome"]), pnl)
        )
        metrics = self._services.metrics
        metrics.trades.labels(NAME, "won" if won else "lost").inc()
        metrics.pnl.labels(NAME).set(self._pnl)
        self._say(
            "settled",
            window=entry["window"],
            outcome=entry["outcome"],
            won=won,
            pnl=round(pnl, 4),
            cost=round(entry["cost"], 4),
            total_pnl=round(self._pnl, 4),
            trades=self._trades,
            wins=self._wins,
            balance=round(self._balance(), 4),
        )

    def _on_feed_problem(self, text: str) -> None:
        # Without prices the strategy places nothing, which looks like a quiet market.
        self._services.outbox.message(
            f"<b>⚠️ 报警（模拟盘）</b>\n{TITLE}：没有参考价格，已停止下单。\n{text}",
            self._services.keyboard(),
        )

    def _on_summary(self, _event: Any) -> None:
        hours = (self._now() - self._started_at) / 3600
        self._services.outbox.message(
            zh.paper_summary(
                TITLE,
                round(hours, 1),
                self._trades,
                self._wins,
                self._pnl,
                self._staked,
                self._balance(),
            ),
            self._services.keyboard(),
        )
