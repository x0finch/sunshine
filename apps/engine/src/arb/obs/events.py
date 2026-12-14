from __future__ import annotations

import logging
from decimal import Decimal
from html import escape

from arb.obs import zh
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox
from arb.orders import OrderIntent
from arb.store.records import FillRecord

log = logging.getLogger(__name__)

VENUE_SUFFIX = ".OKX"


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
    """Turns a warden's events into logs, metrics and Telegram messages.

    Logs stay in English for searching; Telegram messages are written in Chinese for
    the maintainer.
    """

    def __init__(self, metrics: Metrics, outbox: Outbox, dry_run: bool, label: str = "") -> None:
        self._metrics = metrics
        # Which strategy a message is about, where one chat hears several.
        self._label = f" · {escape(label)}" if label else ""
        self._outbox = outbox
        self._tag = "（演练，不下单）" if dry_run else ""

    def _send(self, title: str, lines: list[str]) -> None:
        heading = f"<b>{title}{self._label}{self._tag}</b>"
        self._outbox.message("\n".join([heading, *lines]))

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
        )

    def alert(self, message: str) -> None:
        log.warning("ALERT: %s", message)
        self._send("⚠️ 报警", [_text(message)])

    def refused(self, rule: str, intent: OrderIntent, detail: str) -> None:
        """An order the warden did not hand to the signer."""
        self._metrics.orders_rejected.labels(rule=rule).inc()
        log.warning(
            "Refused [%s]: %s %s %s @ %s: %s",
            rule, intent.intent.value, intent.contracts,
            intent.contract.instrument_id, intent.limit_price, detail,
        )  # fmt: skip
        self._send(
            "🚫 拒单",
            [
                f"规则：<b>{zh.RULES.get(rule, escape(rule))}</b>",
                f"订单：{zh.INTENTS[intent.intent.value]} {_contracts(intent.contracts)} 张 "
                f"{_code(_symbol(intent.contract.instrument_id))} @ {_code(intent.limit_price)}",
                f"详情：{_text(detail)}",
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
