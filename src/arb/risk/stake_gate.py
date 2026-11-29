from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class StakeLimits:
    max_stake: float
    max_orders_per_window: int
    max_trades_per_window: int
    max_trades_per_day: int
    max_daily_loss: float
    min_balance: float


class StakeGate:
    """Pre-trade limits for fixed-stake strategies: every order asks here first.

    It counts what was actually sent and what was actually lost, so a strategy cannot
    talk its way past a limit by miscounting.
    """

    def __init__(self, limits: StakeLimits, enabled: Callable[[], bool]) -> None:
        self._limits = limits
        self._enabled = enabled
        self._orders: dict[int, int] = {}
        self._by_window: dict[int, int] = {}
        self._by_day: dict[str, int] = {}
        self._pnl_by_day: dict[str, float] = {}

    def check(self, stake: float, window: int, day: str, balance: float) -> str | None:
        """The reason an order must not be sent, or None when it may."""
        limits = self._limits
        if not self._enabled():
            return "trading is switched off"
        if stake <= 0 or stake > limits.max_stake:
            return f"stake {stake:.2f} is outside 0..{limits.max_stake:.2f}"
        if balance - stake < limits.min_balance:
            return f"balance {balance:.2f} would fall under {limits.min_balance:.2f}"
        if self._orders.get(window, 0) >= limits.max_orders_per_window:
            return "order limit for this window reached"
        if self._by_window.get(window, 0) >= limits.max_trades_per_window:
            return "trade limit for this window reached"
        if self._by_day.get(day, 0) >= limits.max_trades_per_day:
            return "daily trade limit reached"
        if -self._pnl_by_day.get(day, 0.0) >= limits.max_daily_loss:
            return f"daily loss limit {limits.max_daily_loss:.2f} reached"
        return None

    def record_order(self, window: int) -> None:
        self._orders[window] = self._orders.get(window, 0) + 1
        for old in [w for w in self._orders if w < window - 3600]:
            del self._orders[old]

    def record_trade(self, window: int, day: str) -> None:
        self._by_window[window] = self._by_window.get(window, 0) + 1
        self._by_day[day] = self._by_day.get(day, 0) + 1
        for old in [w for w in self._by_window if w < window - 3600]:
            del self._by_window[old]

    def record_result(self, day: str, pnl: float) -> None:
        self._pnl_by_day[day] = self._pnl_by_day.get(day, 0.0) + pnl

    def daily_pnl(self, day: str) -> float:
        return self._pnl_by_day.get(day, 0.0)
