"""Chinese wording for the notifications the maintainer reads on Telegram.

The platform's own notices only: process exits, key checks, command delivery, reviews and
the warden's fills and refusals. Logs stay in English; this turns them into Chinese at the
edge. Anything unrecognised passes through as is.
"""

from __future__ import annotations

import re
from html import escape

INTENTS = {
    "BUY_OPEN": "买入开仓",
    "SELL_OPEN": "卖出开仓",
    "BUY_CLOSE": "买入平仓",
    "SELL_CLOSE": "卖出平仓",
}
SIDES = {"SELL": "卖出", "BUY": "买入"}
RULES = {"kill_switch": "总开关"}

_PATTERNS: list[tuple[str, str]] = [
    (r"TRADING_ENABLED is not true", "交易总开关未打开"),
]
_COMPILED = [(re.compile(pattern), replacement) for pattern, replacement in _PATTERNS]


def translate(text: str) -> str:
    for pattern, replacement in _COMPILED:
        text = pattern.sub(replacement, text)
    return text


# The process manager (arb.supervisor) -------------------------------------------------


def press_held(strategy: str, text: str, code: str, seconds: int) -> str:
    return (
        f"🎛️ 已收到命令「{escape(text)}」 {escape(strategy)}\n"
        f"请求 {code}，{seconds} 秒后交给策略，之前可在控制台撤销"
    )


def press_refused(strategy: str, text: str, refusal: str) -> str:
    return f"🎛️ 命令「{escape(text)}」被拒绝 {escape(strategy)}\n{escape(refusal)}"


def press_undone(strategy: str, text: str, code: str) -> str:
    return f"↩️ 命令「{escape(text)}」已撤销 {escape(strategy)}\n请求 {code}，没有交给策略"


def press_done(strategy: str, text: str, code: str) -> str:
    return f"🎛️ 命令「{escape(text)}」已交给策略 {escape(strategy)}\n请求 {code}"


_WHY = {"exited": "进程退出", "key_refused": "只读密钥被拒", "beat_lost": "心跳中断"}


def strategy_restarting(strategy: str, event: str, detail: str | None, seconds: int) -> str:
    why = _WHY.get(event, event) + (f"（{escape(detail)}）" if detail else "")
    return f"⚠️ <b>{escape(strategy)}</b> {why}，{seconds} 秒后重启"


def request_failing(words: str, strategy: str, error: object) -> str:
    """A held request whose hold ended could not be carried out; it is tried again each round."""
    return f"⚠️ {words}未能执行 · {strategy}\n{error}\n每轮重试，直到请求过期"


def receipts_broken(why: str) -> str:
    return f"⛔ 签名机回执链校验失败，所有策略已停止 · {why}\n需人工核查后重启进程管理器"


def library_key_refused(fingerprint: str, reason: str) -> str:
    return f"🔑 密钥库只读密钥被拒绝 · {fingerprint or '未知'}\n{reason}"


def library_key_unusable(fingerprint: str, problem: str) -> str:
    return f"🔑 密钥库只读密钥无法使用 · {fingerprint}\n{problem}"


def library_key_venue_refused(fingerprint: str, reason: str) -> str:
    return f"🔑 密钥库只读密钥复查未通过，已停用 · {fingerprint}\n{reason}"


def library_key_not_answered(fingerprint: str) -> str:
    return f"🔑 密钥库只读密钥复查时交易所无应答，继续使用 · {fingerprint}"


def library_key_unreportable(fingerprint: str) -> str:
    return f"🔑 密钥库只读密钥复查通过，但交易所的应答无法显示，继续使用 · {fingerprint}"


def _version(name: str, version: int | None) -> str:
    """A strategy's name, as its newest version's title has it, with a version's number."""
    flat = escape(_one_line(name, 120))
    return flat if version is None else f"{flat} v{version}"


def review_requested(
    name: str,
    version: int | None,
    requested_by: str,
    requester_name: str | None,
    link: str | None,
) -> str:
    """An agent, or the human from a template, asks for a strategy version to be reviewed.

    The name and the submitter come from rows an agent or the console wrote: escaped, and on
    one line.
    """
    if requested_by.startswith("human:"):
        who = "从模板新建"
    else:
        agent = _one_line(requester_name or requested_by, 64)
        named = agent if requester_name else (agent[:8] + "…" if len(agent) > 8 else agent)
        who = f"由 {escape(named)} 提交" if requester_name else f"由代理 {escape(named)} 提交"
    return f"{_version(name, version)} {who}，等你审核" + ("。" if link is None else f"：{link}")


def version_overtaken(name: str, old: int, new: int) -> str:
    """A version still waiting for review was closed by a newer one of the same strategy."""
    return f"{_version(name, old)} 已被 v{new} 取代，不用处理。"


def _one_line(text: str, most: int) -> str:
    flat = re.sub(r"[\x00-\x1f\x7f  ]+", " ", text).strip()
    return flat if len(flat) <= most else flat[:most] + "…"
