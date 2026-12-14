"""Chinese wording for the notifications the maintainer reads on Telegram.

The core emits short English reasons; this turns them into Chinese at the edge so the
trading code stays free of presentation. Anything unrecognised passes through as is.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from datetime import UTC, date, datetime
from decimal import ROUND_DOWN, Decimal
from html import escape
from zoneinfo import ZoneInfo

from arb.config import CollarSettings, TrendSettings
from arb.core.collar import Collar, Mood, Reading
from arb.core.trend import (
    TrendParams,
    TrendSignal,
    Verdict,
    contracts_for_budget,
    premium_per_contract,
)
from arb.core.types import OptionKind, OptionQuote

# Every time shown to the maintainer is in this zone. Logs, the database and the trading
# schedule stay in UTC. A place name, not an offset, so daylight saving is followed.
DISPLAY_TZ = ZoneInfo("America/Vancouver")
# Zone abbreviations changed when Canadian zones stopped switching clocks and now read
# oddly (Vancouver reports "MST" in winter), so times are labelled as local instead.
LOCAL = "本地时间"

ACTIONS = {
    "OPEN": "开仓",
    "HOLD": "持有",
    "CLOSE": "平仓",
    "SKIP": "跳过",
    "AWAIT_SETTLEMENT": "等待结算",
}
TARGETS = {"PUT": "卖 Put（看跌）", "CALL": "卖 Call（看涨）"}
INTENTS = {"SELL_OPEN": "卖出开仓", "BUY_CLOSE": "买回平仓"}
SIDES = {"SELL": "卖出", "BUY": "买入"}
STATES = {"ACTIVE": "正常", "REDUCING": "只许平仓", "HALTED": "停机"}
RULES = {
    "kill_switch": "总开关",
    "trading_state": "交易状态",
    "instrument": "品种白名单",
    "action": "动作白名单",
    "frequency": "频率上限",
    "freshness": "数据新鲜度",
    "price": "价格合理性",
    "single_position": "单一持仓",
    "leverage": "杠杆上限",
}

FEEDS = {"index": "指数价", "quote": "盘口报价", "greeks": "希腊值"}


def _pct(ratio: str) -> str:
    return f"{float(ratio) * 100:.2f}%"


_PATTERNS: list[tuple[str, str | Callable[[re.Match[str]], str]]] = [
    (r"dry run: ", "演练，未发单："),
    (r"strike (\S+) nearest to average", r"行权价 \1 最接近均线"),
    (r"strike not breached", "未破行权价"),
    (r"spot (\S+) crossed strike (\S+)", r"现价 \1 已穿过行权价 \2"),
    (r"position settles today", "持仓今日到期结算"),
    (r"opening paused by operator", "已手动暂停开仓"),
    (r"operator request", "人工操作"),
    (r"operator halt", "人工停机"),
    (r"no listed expiry in range", "没有符合天数范围的到期日"),
    (r"no quoted out-of-the-money strike", "均线附近没有可成交的虚值行权价"),
    (r"equity below one minimum order", "权益不足以下一张"),
    (
        r"index history incomplete: missing (\d+) of (\d+) days, e\.g\. (\S+)",
        r"指数历史不全：\2 天中缺 \1 天（如 \3）",
    ),
    (r"missed the catch-up window", "已错过补做时限"),
    (r"market data never became ready", "行情数据始终未就绪"),
    (r"open timed out", "开仓超时，未成交部分已撤"),
    (r"rejected: ", "被拒："),
    (
        r"(SELL_OPEN|BUY_CLOSE) (\S+) not filled in time",
        lambda m: f"{INTENTS[m.group(1)]} {m.group(2)} 超时未成交",
    ),
    (r"close of (\S+) capped below ask", r"\1 平仓价已到上限，低于卖一价"),
    (r"close order rejected, will retry: ", "平仓单被拒，将重试："),
    (r"emergency close of (\S+): ", r"紧急平仓 \1："),
    (r"emergency close done: bought back (\S+)", r"紧急平仓完成，已买回 \1 张"),
    (r"emergency close incomplete: bought back (\S+)", r"紧急平仓未完成，已买回 \1 张"),
    (r"daily decision is waiting for market data", "每日决策在等待行情或账户数据"),
    (r"market data is (\d+)s old", r"行情数据已 \1 秒未更新"),
    (r"venue polling has failed (\d+) times in a row", r"读取 OKX 已连续失败 \1 次"),
    (r"margin ratio (\S+) below alert line (\S+)", r"保证金率 \1 低于报警线 \2"),
    (r"margin ratio (\S+) < (\S+)", r"保证金率 \1 低于停机线 \2"),
    (
        r"position loss ([\d.]+) > ([\d.]+)",
        lambda m: f"持仓浮亏 {_pct(m.group(1))} 超过上限 {_pct(m.group(2))}",
    ),
    (
        r"daily loss ([\d.]+) > ([\d.]+)",
        lambda m: f"当日亏损 {_pct(m.group(1))} 超过上限 {_pct(m.group(2))}",
    ),
    (r"^HALTED: ", "已停机："),
    (r"^REDUCING: ", "只许平仓："),
    (r"(\S+) is not on (\S+)", r"\1 不在 \2 交易所"),
    (r"(\S+) is not a known option", r"\1 不是已知的期权合约"),
    (r"family (\S+) is not allowed", r"品种 \1 不在白名单内"),
    (r"quantity and price must be positive", "数量和价格必须为正"),
    (r"buy (\S+) exceeds short (\S+)", r"买入 \1 张超过了空头持仓 \2 张"),
    (r"(SELL_OPEN|BUY_CLOSE|\S+) is not allowed", r"不允许的动作 \1"),
    (r"daily order cap reached", "已达到每日订单数上限"),
    (r"daily open cap reached", "已达到每日开仓次数上限"),
    (
        r"(index|quote|greeks) is (\d+)s old",
        lambda m: f"{FEEDS[m.group(1)]}已 {m.group(2)} 秒未更新",
    ),
    (r"(index|quote|greeks) is missing", lambda m: f"缺少{FEEDS[m.group(1)]}"),
    (r"mark price is missing", "缺少标记价"),
    (r"sell (\S+) below floor (\S+)", r"卖价 \1 低于下限 \2"),
    (r"buy (\S+) above ceiling (\S+)", r"买价 \1 高于上限 \2"),
    (r"already holding (\S+)", r"已持有 \1"),
    (r"account equity is missing", "读不到账户权益"),
    (r"contract terms are missing", "读不到合约参数"),
    (r"short notional (\S+) would exceed (\S+)", r"空头名义 \1 BTC 将超过上限 \2 BTC"),
    (r"reconciliation mismatch: venue=(.*) local=(.*)", r"对账不一致：交易所 \1，本地 \2"),
    (r"database write failed: (\S+)", r"数据库写入失败（\1）"),
    (r"uncaught (\S+) in (\S+)", r"程序内部错误 \1（位置 \2）"),
    (r"resumed by operator: ", "人工恢复："),
    (r"TRADING_ENABLED is not true", "交易总开关未打开"),
]
_COMPILED = [(re.compile(pattern), replacement) for pattern, replacement in _PATTERNS]


def translate(text: str) -> str:
    for pattern, replacement in _COMPILED:
        text = pattern.sub(replacement, text)
    return text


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


def describe_short_option(
    is_put: bool,
    strike: Decimal,
    spot: Decimal | None,
    contracts: Decimal,
    multiplier: Decimal,
    equity: Decimal | None,
) -> list[str]:
    """What a short option position is betting on and how large it is, in plain words."""
    level = f"<code>{strike:,.0f}</code>"
    bet = f"赌到期前 BTC 不{'跌破' if is_put else '涨过'} {level}"
    if spot is not None and spot > 0:
        room = (spot - strike) / spot if is_put else (strike - spot) / spot
        if room > 0:
            bet += f"（现价 {spot:,.0f}，还有 {room * 100:.1f}% 空间）"
        else:
            bet += f"（现价 {spot:,.0f}，⚠️ 已越过行权价，下次检查会平仓）"
    lines = [bet]
    notional = abs(contracts) * multiplier
    size = f"名义 <code>{notional.normalize():f}</code> BTC"
    if equity is not None and equity > 0:
        size += f"，实际杠杆 <code>{notional / equity:.2f}</code> 倍"
    lines.append(size)
    return lines


def _trend_lines(signal: TrendSignal, params: TrendParams) -> list[str]:
    up = signal.kind is OptionKind.CALL
    cross = "上穿" if up else "下穿"
    return [
        f"趋势：<b>{'向上' if up else '向下'}</b>"
        f"（{params.fast_days} 日均线 {signal.fast:,.0f} {cross} "
        f"{params.slow_days} 日均线 {signal.slow:,.0f}，现价 {signal.price:,.0f}）",
        f"期权贵不贵：波动率 {signal.volatility:.1%}，比过去一年里 {signal.rank:.0%} 的日子高"
        f"（低于 {params.max_rank:.0%} 才买）",
    ]


def trend_buy(
    signal: TrendSignal,
    quote: OptionQuote,
    equity: Decimal | None,
    params: TrendParams,
    now: datetime,
) -> str:
    """A signal with the exact option to buy. Nothing is ordered by the service."""
    contract = quote.contract
    call = contract.kind is OptionKind.CALL
    assert quote.ask is not None and quote.delta is not None
    each = premium_per_contract(quote.ask, contract)
    each_usd = each * signal.price
    lines = [
        f"<b>📈 趋势信号 {signal.day:%Y-%m-%d}：买入{'看涨' if call else '看跌'}期权</b>",
        *_trend_lines(signal, params),
        "",
        "<b>买哪一张</b>",
        f"合约：<code>{contract.instrument_id}</code>",
        f"行权价 <code>{contract.strike:,.0f}</code>，Delta {abs(quote.delta):.2f}",
        describe_expiry(contract.expiry, now),
        f"卖一价 <code>{quote.ask.normalize():f}</code> BTC，"
        f"每张 <code>{each.normalize():f}</code> BTC（约 {each_usd:,.2f} U）",
        "",
        "<b>买多少</b>",
    ]
    if equity is not None and equity > 0:
        budget = equity * params.budget
        contracts = contracts_for_budget(budget, quote.ask, contract)
        lines.append(
            f"按账户 {equity:.4f} BTC 的 {params.budget:.1%}："
            f"<code>{contracts.normalize():f}</code> 张，"
            f"约花 <code>{(contracts * each).normalize():f}</code> BTC"
        )
    per_thousand = (Decimal(1000) / each_usd).to_integral_value(rounding=ROUND_DOWN)
    lines += [
        f"每 1,000 U 预算：约 <code>{per_thousand}</code> 张",
        "",
        "买入后一直拿到到期，中途不加仓、不止损。亏损最多是付出的权利金。",
        "<i>这只是提示，程序不会下单，买不买由你决定。</i>",
    ]
    return "\n".join(lines)


def trend_too_dear(signal: TrendSignal, params: TrendParams) -> str:
    return "\n".join(
        [
            f"<b>📈 趋势掉头 {signal.day:%Y-%m-%d}：这次不买</b>",
            *_trend_lines(signal, params),
            "期权现在偏贵，按规则跳过，等下一次掉头。",
        ]
    )


def trend_no_contract(signal: TrendSignal, params: TrendParams) -> str:
    return "\n".join(
        [
            f"<b>📈 趋势信号 {signal.day:%Y-%m-%d}：没有合适的合约</b>",
            *_trend_lines(signal, params),
            f"规则要买，但 {params.min_days} 到 {params.max_days} 天后到期的合约里"
            "没有带卖价和 Delta 的，这次跳过。",
        ]
    )


def trend_status(
    seen: tuple[TrendSignal, datetime] | None,
    settings: TrendSettings,
    last_notice: tuple[date, Verdict, str] | None,
    failed: bool,
) -> list[str]:
    """The trend advisor's page."""
    params = settings.params
    due = datetime.combine(date.today(), settings.check_time, tzinfo=UTC) + settings.delay
    lines = ["📈 <b>趋势期权提示</b> · 只提示，不下单"]
    if seen is None:
        lines.append("⚠️ 数据没取到，还没有结论" if failed else "⏳ 程序刚启动，正在读取数据")
        return lines
    signal, checked = seen
    verdicts = {
        Verdict.QUIET: "⚪ 没有信号",
        Verdict.BUY: "🟢 有信号，已发提示",
        Verdict.TOO_DEAR: "🟡 趋势掉头，但期权偏贵，未买",
    }
    up = signal.fast > signal.slow
    cheap = signal.rank < params.max_rank
    if last_notice is None:
        notice = "启动以来没有"
    else:
        day, verdict, symbol = last_notice
        what = f"建议买入 {symbol}" if symbol else verdicts[verdict]
        notice = f"{day:%m-%d} {what}"
    box = [
        f"趋势 <b>{'向上' if up else '向下'}</b>：{params.fast_days} 日均线 {signal.fast:,.0f}，"
        f"{params.slow_days} 日均线 {signal.slow:,.0f}",
        f"期权 <b>{'够便宜' if cheap else '偏贵'}</b>：波动率 {signal.volatility:.1%}，"
        f"比过去一年 {signal.rank:.0%} 的日子高（低于 {params.max_rank:.0%} 才买）",
    ]
    lines += [
        "<blockquote>" + "\n".join(box) + "</blockquote>",
        f"{verdicts[signal.verdict]}（{signal.day:%m-%d}）",
        f"在等：均线{'下穿' if up else '上穿'}" + ("" if cheap else "，并且期权变便宜"),
        "",
        f"<i>每天{LOCAL} {due.astimezone(DISPLAY_TZ):%H:%M} 检查 · 最近提示：{notice}</i>",
        f"<i>读取于{LOCAL} {checked.astimezone(DISPLAY_TZ):%m-%d %H:%M}</i>",
    ]
    if failed:
        lines.append("⚠️ 最近一次检查没取到数据，以上是之前的结论")
    return lines


def trend_failed(day: date, reason: str) -> str:
    return (
        f"<b>⚠️ 趋势信号 {day:%Y-%m-%d} 没算出来</b>\n"
        f"数据没取到，今天不给结论，明天照常检查。\n{translate(reason)}"
    )


def paper_status(
    name: str,
    reference: tuple[float, float, str] | None,
    stale_after_secs: float,
    window: tuple[datetime, datetime],
    strike: float | None,
    held: list[tuple[str, float, float]],
    balance: float,
    hours: float,
    totals: tuple[int, int, float, float],
    recent: list[tuple[datetime, str, float]],
    refusal: str,
    trading: bool,
) -> str:
    """The status page of a paper strategy: is it healthy, what it holds, how it has done.

    `reference` is (price, age in seconds, provider), too old to trade on past
    `stale_after_secs`; `totals` is (settled trades, wins,
    profit, staked); `recent` is (settled at, outcome, profit), newest first.
    """
    sides = {"UP": "涨", "DOWN": "跌"}
    lines = [f"<b>{name}</b> · {'运行中' if trading else '已关闭下单'}"]
    if reference is None:
        lines.append("⚠️ 参考价格：没有数据，不会下单")
    else:
        price, age, provider = reference
        stale = "　⚠️ 已过期" if age > stale_after_secs else ""
        lines.append(f"参考价格：<code>{price:,.2f}</code>（{provider}，{age:.0f} 秒前）{stale}")
    start, end = (t.astimezone(DISPLAY_TZ) for t in window)
    lines += ["", f"<b>本轮</b>（{LOCAL} {start:%H:%M}–{end:%H:%M}）"]
    lines.append(
        "基准价：—（价格还没攒够）" if strike is None else f"基准价：<code>{strike:,.2f}</code>"
    )
    if held:
        for side, shares, cost in held:
            lines.append(f"持仓：买{sides.get(side, side)} {shares:g} 份，成本 {cost:,.2f}")
    else:
        lines.append("持仓：无")
    if refusal:
        lines.append(f"风控拒绝：{refusal}")
    trades, wins, pnl, staked = totals
    lines += ["", f"<b>启动以来</b>（{hours:g} 小时）"]
    if trades:
        lines.append(f"已结算 {trades} 笔，胜 {wins} 笔（{wins / trades:.0%}）")
        lines.append(f"盈亏 {pnl:+,.2f}，投入 {staked:,.2f}")
    else:
        lines.append("还没有结算的交易")
    lines.append(f"模拟余额：<code>{balance:,.2f}</code>")
    if recent:
        lines += ["", "<b>最近几笔</b>"]
        for when, side, profit in recent:
            mark = "✅" if profit > 0 else "❌"
            local = when.astimezone(DISPLAY_TZ)
            lines.append(f"{mark} {local:%m-%d %H:%M} 买{sides.get(side, side)} {profit:+,.2f}")
    return "\n".join(lines)


def paper_summary(
    name: str, hours: float, trades: int, wins: int, pnl: float, staked: float, balance: float
) -> str:
    """Periodic result line for a paper strategy."""
    if not trades:
        return f"<b>模拟盘 · {name}</b>\n过去 {hours:g} 小时没有成交\n模拟余额 {balance:,.2f}"
    return (
        f"<b>模拟盘 · {name}</b>\n"
        f"累计 {trades} 笔，胜 {wins} 笔（{wins / trades:.0%}）\n"
        f"盈亏 {pnl:+,.2f}，投入 {staked:,.2f}，每笔收益率 {pnl / staked:+.1%}\n"
        f"模拟余额 {balance:,.2f}"
    )


MOODS = {
    "Extreme Fear": ("😱", "极度恐惧"),
    "Fear": ("😟", "恐惧"),
    "Neutral": ("😐", "中性"),
    "Greed": ("🙂", "贪婪"),
    "Extreme Greed": ("🤑", "极度贪婪"),
}
# What the rule did on its past signals; said with every list so it is not read as a sell call.
COLLAR_RECORD = "2020 年至今信号响过 7 次：2 次是大顶，5 次不是；3 个大顶漏过 1 个"
# Telegram refuses a longer message, and a pushed message is not split.
COLLAR_MESSAGE_ROOM = 3900


def _mood(mood: Mood | None) -> str:
    if mood is None:
        return "贪婪指数 —（没取到）"
    face, name = MOODS.get(mood.label, ("", mood.label))
    return f"{face} 贪婪指数 <b>{mood.value}</b> · {name}"


def _collar_reading(reading: Reading, settings: CollarSettings) -> list[str]:
    params = settings.params
    return [
        f"距 {params.high_days // 365} 年高点 {reading.high:,.0f}：<b>{reading.from_high:+.1%}</b>",
        f"近 {params.rise_days} 天：<b>{reading.rise:+.1%}</b>",
    ]


def _collar_rule(settings: CollarSettings) -> str:
    params = settings.params
    return (
        f"离最高点 {params.near_high:.0%} 以内，且近 {params.rise_days} 天涨幅不到 "
        f"{params.max_rise:.0%}"
    )


def _collar_table(rows: list[Collar], price: Decimal) -> str:
    """Numbers only, so the columns line up in a fixed-width block."""
    lines = ["   保底            封顶          净收"]
    for c in rows:
        lines.append(
            f"{c.put.contract.strike:>7,.0f} {c.floor:>+5.0%}   "
            f"{c.call.contract.strike:>7,.0f} {c.cap:>+5.0%}   {c.credit * price:>5,.0f} U"
        )
    return "<pre>" + "\n".join(lines) + "</pre>"


def _collar_legs(rows: list[Collar]) -> str:
    lines = ["<b>合约与盘口</b>（点开）"]
    for c in rows:
        assert c.put.ask is not None and c.call.bid is not None
        lines += [
            f"买 <code>{c.put.contract.instrument_id}</code> @ {c.put.ask.normalize():f}",
            f"卖 <code>{c.call.contract.instrument_id}</code> @ {c.call.bid.normalize():f}"
            f"　净收 {c.credit.normalize():f} BTC",
        ]
    return "<blockquote expandable>" + "\n".join(lines) + "</blockquote>"


def collar_offers(
    reading: Reading,
    mood: Mood | None,
    found: list[Collar],
    settings: CollarSettings,
    now: datetime,
    asked: bool,
) -> str:
    """Every zero-cost collar on offer, per coin held. Nothing is ordered by the service."""
    if asked:
        title = "🛡 <b>领口方案</b> · 手动查询"
        state = "🟢 信号已触发" if reading.fired else "⚪ 信号未触发，以下仅供参考"
    else:
        title = f"🛡 <b>领口信号 {reading.day:%Y-%m-%d}</b> · 价格在高位停住了"
        state = "🟢 不是见顶信号：只表示现在买保险不花钱、被封顶的风险相对小"
    head = [
        title,
        "<blockquote>"
        + "\n".join(
            [
                f"BTC <b>{reading.price:,.0f}</b>　{_mood(mood)}",
                *_collar_reading(reading, settings),
            ]
        )
        + "</blockquote>",
        state,
    ]
    foot = ["", f"<i>{COLLAR_RECORD}。只提示，不下单。</i>"]
    if not found:
        return "\n".join([*head, "", "此刻没有不花钱的领口：卖 call 收的钱不够付 put。", *foot])
    by_expiry: dict[datetime, list[Collar]] = {}
    for collar in found:
        by_expiry.setdefault(collar.put.contract.expiry, []).append(collar)
    each = 1 / found[0].put.contract.multiplier
    note = (
        f"每持有 1 BTC：买 put 保底、卖 call 封顶，两边各 {each.normalize():f} 张。"
        "净收按此刻盘口折算，下单前以实际盘口为准。"
    )

    def body(with_legs: bool) -> str:
        lines = [*head, "", note]
        for expiry, rows in by_expiry.items():
            lines += [
                "",
                f"📅 <b>{describe_expiry(expiry, now)}</b>",
                _collar_table(rows, reading.price),
            ]
            if with_legs:
                lines.append(_collar_legs(rows))
        lines += ["", "💡 保底越近，封顶也越近。只给一部分币做，其余留着吃上涨。", *foot]
        return "\n".join(lines)

    text = body(with_legs=True)
    return text if len(text) <= COLLAR_MESSAGE_ROOM else body(with_legs=False)


def collar_status(
    seen: tuple[Reading, datetime] | None,
    mood: Mood | None,
    settings: CollarSettings,
    pushed: date | None,
    failed: bool,
) -> list[str]:
    """The collar advisor's page."""
    due = datetime.combine(date.today(), settings.check_time, tzinfo=UTC) + settings.delay
    lines = ["🛡 <b>领口提示</b> · 只提示，不下单"]
    if seen is None:
        lines += [
            f"<blockquote>{_mood(mood)}</blockquote>",
            "⚠️ 数据没取到，还没有结论" if failed else "⏳ 程序刚启动，正在读取数据",
        ]
        return lines
    reading, _checked = seen
    box = [f"BTC <b>{reading.price:,.0f}</b>　{_mood(mood)}", *_collar_reading(reading, settings)]
    lines += [
        "<blockquote>" + "\n".join(box) + "</blockquote>",
        f"{'🟢 信号已触发' if reading.fired else '⚪ 信号未触发'}（{reading.day:%m-%d}）",
        "",
        f"<i>触发条件：{_collar_rule(settings)}</i>",
        f"<i>每天{LOCAL} {due.astimezone(DISPLAY_TZ):%H:%M} 检查 · "
        f"最近推送：{f'{pushed:%m-%d}' if pushed else '无'}</i>",
    ]
    if failed:
        lines.append("⚠️ 最近一次检查没取到数据，以上是之前的结论")
    return lines


def collar_failed(day: date) -> str:
    return f"⚠️ <b>领口提示 {day:%Y-%m-%d} 没算出来</b>\n数据没取到，明天照常检查。"


def collar_unavailable() -> str:
    return "⚠️ 领口方案没算出来：行情数据暂时取不到，请稍后再点。"


def trend_summary(seen: tuple[TrendSignal, datetime] | None, failed: bool) -> str:
    """The trend advisor in one line, for the overview."""
    if seen is None:
        return f"📈 <b>趋势提示</b> · {'数据没取到' if failed else '读取中'}"
    verdicts = {
        Verdict.QUIET: "⚪ 没有信号",
        Verdict.BUY: "🟢 有信号",
        Verdict.TOO_DEAR: "🟡 期权偏贵未买",
    }
    return f"📈 <b>趋势提示</b> · {verdicts[seen[0].verdict]}" + (
        "（数据未更新）" if failed else ""
    )


def collar_summary(seen: tuple[Reading, datetime] | None, mood: Mood | None, failed: bool) -> str:
    """The collar advisor in one line, for the overview."""
    if seen is None:
        return f"🛡 <b>领口提示</b> · {'数据没取到' if failed else '读取中'}"
    state = "🟢 已触发" if seen[0].fired else "⚪ 未触发"
    return f"🛡 <b>领口提示</b> · {state}\n　 {_mood(mood)}" + ("（数据未更新）" if failed else "")


# The process manager (arb.supervisor) -------------------------------------------------


def child_halted(name: str, exits: int, strategy: str) -> str:
    return (
        f"🛑 <b>{escape(name)}</b> 进程 {exits} 次退出，"
        f"已停机（{escape(strategy)}），需在服务器上人工恢复"
    )


def child_restarting(name: str, code: int | None, seconds: int) -> str:
    return f"⚠️ <b>{escape(name)}</b> 进程退出（代码 {code}），{seconds} 秒后重启"


def read_key_refused(strategy: str, slot: str, reason: str) -> str:
    return f"🔑 只读密钥被拒绝 · {strategy} · {slot}\n{reason}"


def resume_held(strategy: str, code: str, seconds: int) -> str:
    return (
        f"▶️ 已收到恢复交易请求 · {strategy}\n请求 {code} · {seconds} 秒后生效，之前可在控制台撤销"
    )


def resume_undone(strategy: str, code: str) -> str:
    return f"↩️ 恢复交易请求已撤销 · {strategy}\n请求 {code} · 状态没有改变"


def resume_refused(strategy: str, refusal: str) -> str:
    return f"▶️ 恢复交易被拒绝 · {strategy}\n{refusal}"


def resumed(strategy: str, was: str, seen: str) -> str:
    return f"▶️ 已恢复交易 · {strategy}\n原状态 {was} · {seen}"


def request_failing(words: str, strategy: str, error: object) -> str:
    """A held request whose hold ended could not be carried out; it is tried again each round."""
    return f"⚠️ {words}未能执行 · {strategy}\n{error}\n每轮重试，直到请求过期"


def closing(strategy: str, code: str) -> str:
    return (
        f"🛑 已暂停开仓，策略开始平仓 · {strategy}\n"
        f"请求 {code} · 每笔平仓单仍需逐笔审批 · 恢复开仓需人工操作"
    )


_PAUSE = {"pause": "暂停开仓", "resume": "恢复开仓", "close": "立刻平仓"}


def pause_held(strategy: str, action: str, code: str, seconds: int) -> str:
    return (
        f"⏸️ 已收到{_PAUSE[action]}请求 · {strategy}\n"
        f"请求 {code} · {seconds} 秒后生效，之前可在控制台撤销"
    )


def pause_refused(strategy: str, action: str, refusal: str) -> str:
    return f"⏸️ {_PAUSE[action]}请求被拒绝 · {strategy}\n{refusal}"


def pause_undone(strategy: str, action: str, code: str) -> str:
    return f"↩️ {_PAUSE[action]}请求已撤销 · {strategy}\n请求 {code} · 没有改变"


def pause_done(strategy: str, action: str, code: str) -> str:
    if action == "close":
        return closing(strategy, code)
    return f"⏸️ 已{_PAUSE[action]} · {strategy}\n请求 {code}"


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


def read_key_binding_foreign_row(strategy: str, slot: str) -> str:
    return f"🔑 密钥绑定中的交易密钥槽发到了监管进程，已忽略（由签名机决定） · {strategy} · {slot}"


def read_key_bound(strategy: str, slot: str, fingerprint: str) -> str:
    return f"🔑 只读密钥已绑定 · {strategy} · {slot}\n指纹 {fingerprint}"


def read_key_unbound(strategy: str, slot: str, fingerprint: str, why: str) -> str:
    return (
        f"🔑 只读密钥已解除绑定 · {strategy} · {slot}\n"
        f"指纹 {fingerprint} · {why}\n该密钥槽需重新绑定"
    )


def read_key_wrong_env(strategy: str, slot: str, fingerprint: str, why: str) -> str:
    return (
        f"🔑 只读密钥环境不符，暂不使用 · {strategy} · {slot}\n"
        f"指纹 {fingerprint} · {why}\n请绑定与策略环境一致的密钥"
    )


def read_key_binding_refused(strategy: str, reason: str) -> str:
    return f"🔑 只读密钥绑定被拒绝 · {strategy or '未知'}\n{reason}"


_LIMIT = {
    "max_leverage": "最大杠杆",
    "max_open_cycles_per_day": "每日开仓次数上限",
    "max_orders_per_day": "每日开仓单数上限",
    "max_sell_discount_to_mark": "卖价低于标记价上限",
}


def limit_held(strategy: str, limit: str, value: str, code: str, seconds: int) -> str:
    return (
        f"📏 已收到风控限额上调请求 · {strategy}\n{_LIMIT.get(limit, limit)} → {value}\n"
        f"请求 {code} · {seconds} 秒后生效，之前可在控制台撤销"
    )


def limit_refused(strategy: str, refusal: str) -> str:
    return f"📏 风控限额修改被拒绝 · {strategy}\n{refusal}"


def limit_undone(strategy: str, code: str) -> str:
    return f"↩️ 风控限额上调已撤销 · {strategy}\n请求 {code} · 没有改变"


def limit_set(strategy: str, limit: str, value: str) -> str:
    return f"📏 风控限额已生效 · {strategy}\n{_LIMIT.get(limit, limit)} = {value}"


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
