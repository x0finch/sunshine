"""The collar advisor's words for the human, in Chinese.

A notice reaches the chat as plain text (the warden escapes markup) and is at most
`sunshine.MAX_TEXT` long, so a list of collars is sent as a few notices, cut between
expiries.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import sunshine
from sunshine.commands import utc

from collar_rule import Collar, CollarParams, Mood, Reading
from collar_settings import Settings

# Every time in a notice is in this zone. A place name, not an offset, so daylight saving is
# followed.
DISPLAY_TZ = ZoneInfo("America/Vancouver")
LOCAL = "本地时间"

MOODS = {
    "Extreme Fear": ("😱", "极度恐惧"),
    "Fear": ("😟", "恐惧"),
    "Neutral": ("😐", "中性"),
    "Greed": ("🙂", "贪婪"),
    "Extreme Greed": ("🤑", "极度贪婪"),
}
# What the rule did on its past signals; said with every list so it is not read as a sell call.
RECORD = "2020 年至今信号响过 7 次：2 次是大顶，5 次不是；3 个大顶漏过 1 个"
# Room for "（2/3）" on a notice's first line.
ROOM = sunshine.MAX_TEXT - 16
# The warden takes twenty notices an hour: a list longer than this drops the contract details.
MAX_NOTICES = 5


def mood_words(mood: Mood | None) -> str:
    if mood is None:
        return "贪婪指数 —（没取到）"
    face, name = MOODS.get(mood.label, ("", mood.label))
    return f"{face} 贪婪指数 {mood.value} · {name}".strip()


def reading_lines(reading: Reading, params: CollarParams) -> list[str]:
    return [
        f"距 {params.high_days // 365} 年高点 {reading.high:,.0f}：{reading.from_high:+.1%}",
        f"近 {params.rise_days} 天：{reading.rise:+.1%}",
    ]


def rule_words(params: CollarParams) -> str:
    return (
        f"离最高点 {params.near_high:.0%} 以内，且近 {params.rise_days} 天涨幅不到 "
        f"{params.max_rise:.0%}"
    )


def describe_expiry(expiry: datetime, now: datetime) -> str:
    """When a contract expires and how long that is from now."""
    left = expiry - now
    when = f"{LOCAL} {expiry.astimezone(DISPLAY_TZ):%m-%d %H:%M}"
    if left.total_seconds() <= 0:
        return f"{when} 已到期，等待结算"
    if left.days >= 1:
        remaining = f"{left.days} 天"
    else:
        remaining = f"{max(int(left.total_seconds() // 3600), 1)} 小时"
    return f"{when} 到期（剩 {remaining}）"


def _row(c: Collar, reading: Reading) -> str:
    return (
        f"保底 {c.put.contract.strike:,.0f}（{c.floor:+.0%}）　"
        f"封顶 {c.call.contract.strike:,.0f}（{c.cap:+.0%}）　"
        f"净收 {c.credit * reading.price:,.0f} U"
    )


def _legs(c: Collar) -> list[str]:
    assert c.put.ask is not None and c.call.bid is not None
    return [
        f"买 {c.put.contract.instrument_id} @ {c.put.ask.normalize():f}",
        f"卖 {c.call.contract.instrument_id} @ {c.call.bid.normalize():f}"
        f"　净收 {c.credit.normalize():f} BTC",
    ]


def _pack(blocks: list[str]) -> list[str]:
    """Blocks joined by an empty line into as few notices as hold them; a block too long for
    one notice is cut between its lines."""
    notices: list[str] = []
    current = ""
    for block in blocks:
        pieces = [block]
        if len(block) > ROOM:
            pieces = []
            for line in block.split("\n"):
                if pieces and len(pieces[-1]) + 1 + len(line) <= ROOM:
                    pieces[-1] += "\n" + line
                else:
                    pieces.append(line[:ROOM])
        for piece in pieces:
            if current and len(current) + 2 + len(piece) > ROOM:
                notices.append(current)
                current = ""
            current = f"{current}\n\n{piece}" if current else piece
    if current:
        notices.append(current)
    return notices


def _numbered(notices: list[str]) -> list[str]:
    if len(notices) == 1:
        return notices
    total = len(notices)
    out = []
    for number, text in enumerate(notices, start=1):
        first, _, rest = text.partition("\n")
        mark = f"（{number}/{total}）"
        head = f"{first}{mark}" if number == 1 else f"🛡 领口方案{mark}\n{first}"
        out.append(f"{head}\n{rest}" if rest else head)
    return out


def offers(
    reading: Reading,
    mood: Mood | None,
    found: list[Collar],
    params: CollarParams,
    now: datetime,
    asked: bool,
) -> list[str]:
    """Every zero-cost collar on offer, per coin held, as the notices to send in order.
    Nothing is ordered by the strategy."""
    if asked:
        title = "🛡 领口方案 · 手动查询"
        state = "🟢 信号已触发" if reading.fired else "⚪ 信号未触发，以下仅供参考"
    else:
        title = f"🛡 领口信号 {reading.day:%Y-%m-%d} · 价格在高位停住了"
        state = "🟢 不是见顶信号：只表示现在买保险不花钱、被封顶的风险相对小"
    head = "\n".join(
        [
            title,
            f"BTC {reading.price:,.0f}　{mood_words(mood)}",
            *reading_lines(reading, params),
            state,
        ]
    )
    foot = f"{RECORD}。只提示，不下单。"
    if not found:
        return _pack([head, "此刻没有不花钱的领口：卖 call 收的钱不够付 put。", foot])
    by_expiry: dict[datetime, list[Collar]] = {}
    for collar in found:
        by_expiry.setdefault(collar.put.contract.expiry, []).append(collar)
    each = 1 / found[0].put.contract.multiplier
    note = (
        f"每持有 1 BTC：买 put 保底、卖 call 封顶，两边各 {each.normalize():f} 张。"
        "净收按此刻盘口折算，下单前以实际盘口为准。"
    )
    tip = "💡 保底越近，封顶也越近。只给一部分币做，其余留着吃上涨。"

    def notices(with_legs: bool) -> list[str]:
        blocks = [f"{head}\n\n{note}"]
        for expiry, rows in by_expiry.items():
            lines = [f"📅 {describe_expiry(expiry, now)}"]
            for c in rows:
                lines.append(_row(c, reading))
                if with_legs:
                    lines += _legs(c)
            blocks.append("\n".join(lines))
        return _numbered(_pack([*blocks, f"{tip}\n{foot}"]))

    full = notices(with_legs=True)
    return full if len(full) <= MAX_NOTICES else notices(with_legs=False)


def failed(day: date) -> str:
    return f"⚠️ 领口提示 {day:%Y-%m-%d} 没算出来\n数据没取到，明天照常检查。"


def unavailable() -> str:
    return "⚠️ 领口方案没算出来：行情数据暂时取不到，请稍后再点。"


@dataclass(frozen=True, slots=True)
class View:
    """What the advisor last saw and did: all its report is written from."""

    seen: Reading | None
    mood: Mood | None
    pushed: date | None
    done: date | None
    failed: bool


def next_check(now: datetime, settings: Settings, done: date | None) -> datetime:
    day = now.astimezone(UTC).date()
    due = datetime.combine(day, settings.check_time, tzinfo=UTC) + settings.delay
    if done == day or now - due > settings.catchup:
        return due + timedelta(days=1)
    return max(now, due)


def report(view: View, settings: Settings, now: datetime) -> dict[str, Any]:
    """Where the price stands against the rule, the mood index and the last signal sent
    (report.schema.json)."""
    out: dict[str, Any] = {"version": 1, "next_at": utc(next_check(now, settings, view.done))}
    felt: list[dict[str, Any]] = []
    if view.mood is not None:
        _, name = MOODS.get(view.mood.label, ("", view.mood.label))
        felt = [{"name": f"贪婪指数（{name}）", "value": view.mood.value, "kind": "count"}]
    if view.seen is None:
        if view.failed:
            summary, state = "数据没取到，还没有结论。只提示，不下单。", "没取到"
        else:
            summary, state = "程序刚启动，正在读取数据。只提示，不下单。", "读取中"
        return {**out, "summary": summary, "state": state, "metrics": felt}
    reading, params = view.seen, settings.params
    years = params.high_days // 365
    fired = "已触发" if reading.fired else "未触发"
    usd = {"kind": "price", "unit": "USD"}
    metrics = [
        {"name": "BTC 现价", "value": float(reading.price), **usd},
        {"name": f"{years} 年高点", "value": float(reading.high), **usd},
        {"name": f"距 {years} 年高点", "value": float(reading.from_high), "kind": "percent"},
        {"name": f"近 {params.rise_days} 天涨幅", "value": float(reading.rise), "kind": "percent"},
        *felt,
    ]
    pushed = f"{view.pushed:%m-%d}" if view.pushed else "无"
    details = [
        {"format": "plain", "text": f"触发条件：{rule_words(params)}。"},
        {"format": "plain", "text": f"最近推送：{pushed}。"},
    ]
    if view.mood is None:
        details.append({"format": "plain", "text": f"{mood_words(None)}。"})
    if view.failed:
        details.append({"format": "plain", "text": "⚠️ 最近一次检查没取到数据，以上是之前的结论。"})
    light = "🟢" if reading.fired else "⚪"
    return {
        **out,
        "summary": f"{light} 信号{fired}（{reading.day:%m-%d}）。只提示，不下单。",
        "state": f"{fired}（数据未更新）" if view.failed else fired,
        "metrics": metrics,
        "details": details,
    }
