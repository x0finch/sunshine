from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import UTC, datetime
from decimal import Decimal
from html import escape

from arb.control.types import Keyboard
from arb.core.ports import DecisionRecord, FillRecord, TradingState
from arb.core.types import OptionKind, OrderIntent, Position
from arb.obs import zh
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox

log = logging.getLogger(__name__)

VENUE_SUFFIX = ".OKX"


def _num(value: Decimal | None, places: int, grouped: bool = False) -> str:
    if value is None:
        return "—"
    return f"{value:,.{places}f}" if grouped else f"{value:.{places}f}"


def _contracts(value: Decimal) -> str:
    return f"{value.normalize():f}"


def _symbol(instrument_id: str | None) -> str:
    return instrument_id.removesuffix(VENUE_SUFFIX) if instrument_id else "—"


def _code(text: object) -> str:
    """Monospace, which also makes a value copyable with one tap in Telegram."""
    return f"<code>{escape(str(text))}</code>"


def _text(text: str) -> str:
    # Reasons can quote venue error text; it must not be read as markup.
    return escape(zh.translate(text))


class EventFanout:
    """Turns domain events into logs, metrics, Telegram messages and heartbeats.

    Logs stay in English for searching; Telegram messages are written in Chinese for
    the maintainer.
    """

    def __init__(
        self,
        metrics: Metrics,
        outbox: Outbox,
        decision_heartbeat_url: str | None,
        dry_run: bool,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
        simulated: bool = False,
        label: str = "",
    ) -> None:
        self._metrics = metrics
        # Which strategy a message is about, where one chat hears several.
        self._label = f" · {escape(label)}" if label else ""
        self._outbox = outbox
        self._decision_url = decision_heartbeat_url
        self._now = now
        self._tag = "（模拟盘）" if simulated else "（演练，不下单）" if dry_run else ""
        self._keyboard: Callable[[], Keyboard] = lambda: ()
        self._used_params: Callable[[], str] = lambda: ""

    def set_keyboard(self, keyboard: Callable[[], Keyboard]) -> None:
        """Attach the operator buttons to the messages an operator is likely to act on."""
        self._keyboard = keyboard

    def set_used_params(self, describe: Callable[[], str]) -> None:
        """Supplies the parameter line shown when a decision opens a position."""
        self._used_params = describe

    def _send(self, title: str, lines: list[str], actionable: bool = False) -> None:
        buttons = self._keyboard() if actionable else ()
        heading = f"<b>{title}{self._label}{self._tag}</b>"
        self._outbox.message("\n".join([heading, *lines]), buttons)

    def decision(
        self, record: DecisionRecord, position: Position | None, equity: Decimal | None
    ) -> None:
        if record.index_price is not None:
            self._metrics.index_price.set(float(record.index_price))
        if record.moving_average is not None:
            self._metrics.ma30.set(float(record.moving_average))
        if record.target is not None:
            self._metrics.signal_side.set(1 if record.target == OptionKind.PUT.name else -1)
        self._metrics.last_check.set(self._now().timestamp())
        log.info(
            "Decision %s: %s (%s) index=%s ma=%s target=%s contract=%s filled=%s/%s equity=%s",
            record.day, record.action, record.reason, record.index_price,
            record.moving_average, record.target, record.instrument_id,
            record.filled, record.contracts, equity,
        )  # fmt: skip

        lines = [
            f"动作：<b>{zh.ACTIONS.get(record.action, escape(record.action))}</b>",
            f"原因：{_text(record.reason)}",
            f"指数：{_code(_num(record.index_price, 1, True))}　"
            f"均线：{_code(_num(record.moving_average, 1, True))}",
            f"方向：{zh.TARGETS.get(record.target or '', '—')}",
        ]
        if record.instrument_id:
            lines.append(f"合约：{_code(_symbol(record.instrument_id))}")
        if record.contracts:
            lines.append(f"成交：{_contracts(record.filled)} / {_contracts(record.contracts)} 张")
        held = (
            f"{_contracts(position.contracts)} 张 {_code(_symbol(position.contract.instrument_id))}"
            f" · {zh.describe_expiry(position.contract.expiry, self._now())}"
            if position
            else "无"
        )
        lines.append(f"持仓：{held}")
        if position:
            contract = position.contract
            lines += zh.describe_short_option(
                contract.kind is OptionKind.PUT,
                contract.strike,
                record.index_price,
                position.contracts,
                contract.multiplier,
                equity,
            )
        lines.append(f"权益：{_code(_num(equity, 5))} BTC")
        used = self._used_params() if record.action == "OPEN" else ""
        if used:
            lines.append(f"本次使用：{used}")
        self._send(f"📋 每日决策 {record.day}", lines, actionable=True)
        self._outbox.ping(self._decision_url)

    def fill(self, fill: FillRecord) -> None:
        log.info(
            "Fill: %s %s %s @ %s (fee %s)",
            fill.side, fill.contracts, fill.instrument_id, fill.price, fill.fee,
        )  # fmt: skip
        self._send(
            "✅ 成交",
            [
                f"<b>{zh.SIDES.get(fill.side, escape(fill.side))}</b> "
                f"{_contracts(fill.contracts)} 张 {_code(_symbol(fill.instrument_id))}",
                f"价格：{_code(fill.price)} BTC",
                (
                    "手续费：回执不含，见账户"
                    if fill.fee is None
                    else f"手续费：{_code(f'{abs(fill.fee):f}')} BTC"
                ),
            ],
            actionable=True,
        )

    def alert(self, message: str) -> None:
        log.warning("ALERT: %s", message)
        self._send("⚠️ 报警", [_text(message)])

    def risk_reject(self, rule: str, intent: OrderIntent, detail: str) -> None:
        self._metrics.orders_rejected.labels(rule=rule).inc()
        log.warning(
            "Risk reject [%s]: %s %s %s @ %s: %s",
            rule, intent.intent.value, intent.contracts,
            intent.contract.instrument_id, intent.limit_price, detail,
        )  # fmt: skip
        self._send(
            "🚫 风控拒单",
            [
                f"规则：<b>{zh.RULES.get(rule, escape(rule))}</b>",
                f"订单：{zh.INTENTS[intent.intent.value]} {_contracts(intent.contracts)} 张 "
                f"{_code(_symbol(intent.contract.instrument_id))} @ {_code(intent.limit_price)}",
                f"详情：{_text(detail)}",
            ],
        )

    def state_change(self, old: TradingState, new: TradingState, reason: str) -> None:
        self._metrics.set_state(new)
        log.warning("trading state %s -> %s: %s", old.value, new.value, reason)
        self._send(
            "🛑 交易状态变化",
            [
                f"{zh.STATES[old.value]} → <b>{zh.STATES[new.value]}</b>",
                f"原因：{_text(reason)}",
                "恢复需要人工操作。",
            ],
        )

    def order_submitted(self, intent: OrderIntent, order_id: str, dry_run: bool) -> None:
        if dry_run:
            log.info(
                "DRY RUN, not sent: %s %s %s @ %s",
                intent.intent.value, intent.contracts,
                intent.contract.instrument_id, intent.limit_price,
            )  # fmt: skip
            return
        self._metrics.orders_submitted.inc()
        log.info("order %s sent: %s %s", order_id, intent.intent.value, intent.limit_price)

    def started(self, version: str) -> None:
        log.info("started, version %s", version)
        self._send("🟢 程序启动", [f"版本：{_code(version)}"])

    def stopped(self, version: str) -> None:
        log.info("stopped, version %s", version)
        self._send("⚪ 程序退出", [f"版本：{_code(version)}"])
