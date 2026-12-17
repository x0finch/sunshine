"""The collar list's words for the human, in Chinese: a report (report.schema.json) whose
details are the list, cut between expiries so each detail stays under the report's cap.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sunshine.commands import utc

from offers_rule import Collar, CollarParams, Mood, Reading

MOODS = {
    "Extreme Fear": "极度恐惧",
    "Fear": "恐惧",
    "Neutral": "中性",
    "Greed": "贪婪",
    "Extreme Greed": "极度贪婪",
}
# What the rule did on its past signals; said with every list so it is not read as a sell call.
RECORD = "2020 年至今信号响过 7 次：2 次是大顶，5 次不是；3 个大顶漏过 1 个"
# report.schema.json: a detail's text and the number of details.
MAX_DETAIL = 1000
MAX_DETAILS = 10


def rule_words(params: CollarParams) -> str:
    return (
        f"离最高点 {params.near_high:.0%} 以内，且近 {params.rise_days} 天涨幅不到 "
        f"{params.max_rise:.0%}"
    )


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
    """Blocks joined by an empty line into as few details as hold them; a block too long for
    one detail is cut between its lines."""
    details: list[str] = []
    current = ""
    for block in blocks:
        pieces = [block]
        if len(block) > MAX_DETAIL:
            pieces = []
            for line in block.split("\n"):
                if pieces and len(pieces[-1]) + 1 + len(line) <= MAX_DETAIL:
                    pieces[-1] += "\n" + line
                else:
                    pieces.append(line[:MAX_DETAIL])
        for piece in pieces:
            if current and len(current) + 2 + len(piece) > MAX_DETAIL:
                details.append(current)
                current = ""
            current = f"{current}\n\n{piece}" if current else piece
    if current:
        details.append(current)
    return details


def _list(found: list[Collar], reading: Reading, now: datetime, room: int) -> list[str]:
    """The collars by expiry, in at most `room` details; with each one's two contracts while
    that fits."""
    by_expiry: dict[datetime, list[Collar]] = {}
    for collar in found:
        by_expiry.setdefault(collar.put.contract.expiry, []).append(collar)

    def blocks(with_legs: bool) -> list[str]:
        out = []
        for expiry, rows in by_expiry.items():
            # The console writes a time marked so in the reader's own zone.
            lines = [f"📅 {{at: {utc(expiry)}}} 到期（剩 {(expiry - now).days} 天）"]
            for c in rows:
                lines.append(_row(c, reading))
                if with_legs:
                    lines += _legs(c)
            out.append("\n".join(lines))
        return _pack(out)

    full = blocks(with_legs=True)
    if len(full) <= room:
        return full
    short = blocks(with_legs=False)
    if len(short) <= room:
        return short
    return [*short[: room - 1], "列表太长，其余到期日没有列出。"]


def unavailable() -> dict[str, Any]:
    return {
        "version": 1,
        "summary": "⚠️ 领口方案没算出来：行情数据暂时取不到，请稍后再刷新。只提示，不下单。",
        "state": "没取到",
    }


def report(
    reading: Reading, mood: Mood | None, found: list[Collar], params: CollarParams, now: datetime
) -> dict[str, Any]:
    """Every zero-cost collar on offer right now, per coin held, whatever the signal says."""
    years = params.high_days // 365
    fired = "已触发" if reading.fired else "未触发"
    light = "🟢" if reading.fired else "⚪"
    usd = {"kind": "price", "unit": "USD"}
    metrics: list[dict[str, Any]] = [
        {"name": "BTC 现价", "value": float(reading.price), **usd},
        {"name": f"{years} 年高点", "value": float(reading.high), **usd},
        {"name": f"距 {years} 年高点", "value": float(reading.from_high), "kind": "percent"},
        {"name": f"近 {params.rise_days} 天涨幅", "value": float(reading.rise), "kind": "percent"},
        {"name": "不花钱的领口", "value": len(found), "kind": "count"},
    ]
    if mood is not None:
        name = MOODS.get(mood.label, mood.label)
        metrics.append({"name": f"贪婪指数（{name}）", "value": mood.value, "kind": "count"})
    signal = f"{light} 信号{fired}" if reading.fired else f"{light} 信号{fired}，以下仅供参考"
    head = [f"信号的条件：{rule_words(params)}。"]
    if mood is None:
        head.append("贪婪指数 —（没取到）。")
    foot = f"{RECORD}。只提示，不下单。"
    if not found:
        texts = [*head, "此刻没有不花钱的领口：卖 call 收的钱不够付 put。", foot]
        summary = f"{signal}。此刻没有不花钱的领口。只提示，不下单。"
    else:
        each = 1 / found[0].put.contract.multiplier
        note = (
            f"每持有 1 BTC：买 put 保底、卖 call 封顶，两边各 {each.normalize():f} 张。"
            "净收按此刻盘口折算，下单前以实际盘口为准。"
        )
        tip = "💡 保底越近，封顶也越近。只给一部分币做，其余留着吃上涨。"
        opening, closing = "\n".join([*head, note]), f"{tip}\n{foot}"
        texts = [opening, *_list(found, reading, now, MAX_DETAILS - 2), closing]
        summary = f"{signal}。此刻有 {len(found)} 个不花钱的领口。只提示，不下单。"
    return {
        "version": 1,
        "summary": summary,
        "state": fired,
        "metrics": metrics,
        "details": [{"format": "plain", "text": text} for text in texts],
    }
