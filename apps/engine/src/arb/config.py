from __future__ import annotations

import math
import os
from dataclasses import dataclass, replace
from datetime import time, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml

from arb.core.chaser import ChaserParams
from arb.core.collar import CollarParams
from arb.core.decision import StrategyParams
from arb.core.trend import TrendParams
from arb.risk.limits import RiskLimits

CONFIG_DIR = Path(os.environ.get("ARB_CONFIG_DIR", "config"))
# Where hosted and remote strategies trade: the venue whose ids the engine's instruments carry
# and the option families their nodes load. Not limits: what a strategy does there is its own,
# and a human approves each order at the signer (#86).
PLATFORM_VENUE = "OKX"
PLATFORM_FAMILIES = ("BTC-USD",)
TRUE_VALUES = {"1", "true", "yes", "on"}


def approval_hold() -> timedelta:
    """How long an approved act waits before it takes effect, and can be undone meanwhile:
    `APPROVAL_HOLD_SECONDS`, 10 by default, as the signer's `approval_hold_seconds` (#72).

    The supervisor holds passkey-signed requests for it; Telegram's pause, resume and close
    wait for it too, so both ways in behave the same."""
    raw = os.environ.get("APPROVAL_HOLD_SECONDS", "10")
    try:
        seconds = float(raw)
    except ValueError:
        seconds = -1
    if not math.isfinite(seconds) or seconds < 0:
        raise SystemExit(f"APPROVAL_HOLD_SECONDS must be a number of seconds, not {raw!r}")
    return timedelta(seconds=seconds)


def env_flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in TRUE_VALUES


def parse_time(text: str) -> time:
    hours, minutes = text.split(":")
    return time(int(hours), int(minutes))


def _decimal(value: Any) -> Decimal | None:
    return None if value is None else Decimal(str(value))


def _required(value: Any) -> Decimal:
    return Decimal(str(value))


@dataclass(frozen=True, slots=True)
class StrategySettings:
    venue: str
    family: str
    index_symbol: str
    check_time: time
    params: StrategyParams
    chaser: ChaserParams
    catchup: timedelta
    clock_interval_secs: int


@dataclass(frozen=True, slots=True)
class TrendSettings:
    family: str
    index_symbol: str
    volatility_currency: str
    check_time: time
    # Wait after the check time before reading the day's data.
    delay: timedelta
    catchup: timedelta
    params: TrendParams


@dataclass(frozen=True, slots=True)
class CollarSettings:
    family: str
    index_symbol: str
    check_time: time
    delay: timedelta
    catchup: timedelta
    # While a signal lasts, say it again only after this long.
    repeat_after: timedelta
    params: CollarParams


@dataclass(frozen=True, slots=True)
class RiskSettings:
    limits: RiskLimits
    reconcile_time: time
    sample_interval_secs: int
    engine_submit_rate: str
    engine_modify_rate: str


@dataclass(frozen=True, slots=True)
class Runtime:
    """Deployment switches. Secrets are read from the environment by their consumers."""

    environment: str
    dry_run: bool
    database_url: str | None
    metrics_port: int
    telegram_token: str | None
    telegram_chat_id: str | None
    # Telegram user ids allowed to send commands. Empty means nobody can.
    telegram_admin_ids: frozenset[int]
    # The notification chat: its members may read status, admins alone may change things.
    telegram_viewer_chats: frozenset[int]
    heartbeat_alive_url: str | None
    heartbeat_decision_url: str | None
    version: str
    # Used only for a dry run without credentials.
    paper_equity: Decimal | None

    def read_only(self) -> Runtime:
        """The same operators, able to read status and nothing else.

        A private chat's id is its user's id, so listing the operators as viewer chats
        lets each of them ask in a direct message as well as in the notification chat.
        """
        return replace(
            self,
            telegram_admin_ids=frozenset(),
            telegram_viewer_chats=self.telegram_viewer_chats | self.telegram_admin_ids,
        )

    @staticmethod
    def from_env() -> Runtime:
        environment = os.environ.get("ARB_ENV", "demo").lower()
        # `rehearsal` is a local run against a stand-in venue (`arb.rehearsal`); like demo.
        if environment not in ("demo", "live", "sandbox", "rehearsal"):
            raise ValueError(
                f"ARB_ENV must be demo, live, sandbox or rehearsal, got {environment!r}"
            )
        return Runtime(
            environment=environment,
            # Unset means dry run: sending orders is always an explicit choice.
            dry_run=env_flag("DRY_RUN", True),
            database_url=os.environ.get("DATABASE_URL") or None,
            metrics_port=int(os.environ.get("METRICS_PORT", "9091")),
            telegram_token=os.environ.get("TELEGRAM_BOT_TOKEN") or None,
            telegram_chat_id=os.environ.get("TELEGRAM_CHAT_ID") or None,
            telegram_admin_ids=_admin_ids(),
            telegram_viewer_chats=_viewer_chats(),
            heartbeat_alive_url=os.environ.get("HEARTBEAT_ALIVE_URL") or None,
            heartbeat_decision_url=os.environ.get("HEARTBEAT_DECISION_URL") or None,
            version=os.environ.get("ARB_VERSION", "dev"),
            paper_equity=_decimal(os.environ.get("PAPER_EQUITY_BTC") or None),
        )


def _admin_ids() -> frozenset[int]:
    raw = os.environ.get("TELEGRAM_ADMIN_IDS", "")
    ids = {int(part) for part in raw.replace(",", " ").split() if part.strip().isdigit()}
    if not ids:
        # A private chat's id is the user's own id, so a bot that already notifies one
        # person can take that person's commands without extra setup. Group ids are
        # negative and never qualify.
        chat = os.environ.get("TELEGRAM_CHAT_ID", "")
        if chat.isdigit():
            ids.add(int(chat))
    return frozenset(ids)


def _viewer_chats() -> frozenset[int]:
    chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    return frozenset({int(chat)}) if chat.lstrip("-").isdigit() else frozenset()


def trading_enabled() -> bool:
    """Kill switch, read on every order so it can be flipped without a deploy."""
    return env_flag("TRADING_ENABLED", False)


def load_strategy(path: Path) -> StrategySettings:
    raw = yaml.safe_load(path.read_text())
    days = raw["expiry_days"]
    chaser = raw["chaser"]
    return StrategySettings(
        venue=raw["venue"],
        family=raw["family"],
        index_symbol=raw["index_symbol"],
        check_time=parse_time(raw["check_time_utc"]),
        params=StrategyParams(
            ma_window=int(raw["ma_window_days"]),
            min_days=int(days["min"]),
            max_days=int(days["max"]),
            target_days=int(days["target"]),
            leverage=_required(raw["leverage"]),
            max_spread_ratio=_required(raw["max_spread_ratio"]),
        ),
        chaser=ChaserParams(
            step_secs=int(chaser["step_secs"]),
            open_timeout_secs=int(chaser["open_timeout_secs"]),
            step_spread_fraction=_required(chaser["step_spread_fraction"]),
            close_cap_mark_ratio=_required(chaser["close_cap_mark_ratio"]),
        ),
        catchup=timedelta(hours=float(raw["catchup_hours"])),
        clock_interval_secs=int(raw["clock_interval_secs"]),
    )


def load_trend(path: Path) -> TrendSettings:
    raw = yaml.safe_load(path.read_text())
    days = raw["expiry_days"]
    return TrendSettings(
        family=raw["family"],
        index_symbol=raw["index_symbol"],
        volatility_currency=raw["volatility_currency"],
        check_time=parse_time(raw["check_time_utc"]),
        delay=timedelta(minutes=float(raw["delay_mins"])),
        catchup=timedelta(hours=float(raw["catchup_hours"])),
        params=TrendParams(
            fast_days=int(raw["fast_days"]),
            slow_days=int(raw["slow_days"]),
            history_days=int(raw["history_days"]),
            rank_window_days=int(raw["rank_window_days"]),
            max_rank=float(raw["max_rank"]),
            min_days=int(days["min"]),
            max_days=int(days["max"]),
            target_days=int(days["target"]),
            target_delta=_required(raw["target_delta"]),
            budget=_required(raw["budget"]),
        ),
    )


def load_collar(path: Path) -> CollarSettings:
    raw = yaml.safe_load(path.read_text())
    days = raw["expiry_days"]
    return CollarSettings(
        family=raw["family"],
        index_symbol=raw["index_symbol"],
        check_time=parse_time(raw["check_time_utc"]),
        delay=timedelta(minutes=float(raw["delay_mins"])),
        catchup=timedelta(hours=float(raw["catchup_hours"])),
        repeat_after=timedelta(days=float(raw["repeat_after_days"])),
        params=CollarParams(
            high_days=int(raw["high_days"]),
            near_high=_required(raw["near_high"]),
            rise_days=int(raw["rise_days"]),
            max_rise=_required(raw["max_rise"]),
            min_days=int(days["min"]),
            max_days=int(days["max"]),
            floors=tuple(_required(f) for f in raw["floors"]),
            floor_slack=_required(raw["floor_slack"]),
        ),
    )


def load_risk(path: Path) -> RiskSettings:
    raw = yaml.safe_load(path.read_text())
    engine = raw["engine"]
    return RiskSettings(
        limits=RiskLimits(
            venue=raw["venue"],
            allowed_families=tuple(raw["allowed_families"]),
            max_leverage=_required(raw["max_leverage"]),
            max_open_cycles_per_day=int(raw["max_open_cycles_per_day"]),
            max_orders_per_day=int(raw["max_orders_per_day"]),
            max_data_age_secs=int(raw["max_data_age_secs"]),
            max_sell_discount_to_mark=_required(raw["max_sell_discount_to_mark"]),
            max_buy_premium_to_mark=_required(raw["max_buy_premium_to_mark"]),
            margin_ratio_alert=_decimal(raw["margin_ratio_alert"]),
            margin_ratio_halt=_decimal(raw["margin_ratio_halt"]),
            max_daily_loss_ratio=_decimal(raw["max_daily_loss_ratio"]),
            emergency_close_loss_ratio=_decimal(raw["emergency_close_loss_ratio"]),
        ),
        reconcile_time=parse_time(raw["reconcile_time_utc"]),
        sample_interval_secs=int(raw["sample_interval_secs"]),
        engine_submit_rate=str(engine["max_order_submit_rate"]),
        engine_modify_rate=str(engine["max_order_modify_rate"]),
    )
