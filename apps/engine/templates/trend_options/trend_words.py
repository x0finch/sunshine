"""What the human reads from the advisor: its notices and its report, in Chinese.

A notice is plain text: the warden escapes it, so markup would arrive as written. Every
notice fits the warden's cap (`sunshine.MAX_TEXT`).
"""

from __future__ import annotations

from datetime import date, datetime
from decimal import ROUND_DOWN, Decimal
from typing import Any
from zoneinfo import ZoneInfo

from sunshine.commands import utc

from trend_rule import (
    OptionKind,
    OptionQuote,
    TrendParams,
    TrendSignal,
    Verdict,
    contracts_for_budget,
    premium_per_contract,
)

# Zone abbreviations read oddly where a zone stopped switching clocks, so a time shown to the
# human is labelled as local instead.
LOCAL = "本地时间"
# The second sizing a signal gives, for a budget that is not the account's.
BUDGET_USD = Decimal(1000)

VERDICTS = {
    Verdict.QUIET: "没有信号",
    Verdict.BUY: "有信号，已发提示",
    Verdict.TOO_DEAR: "趋势掉头，但期权偏贵，未买",
}
STATES = {Verdict.QUIET: "没有信号", Verdict.BUY: "有信号", Verdict.TOO_DEAR: "期权偏贵未买"}
ADVICE_ONLY = "只提示，不下单"

# The last notice sent: its day, verdict and, for a purchase, the contract.
Notice = tuple[date, Verdict, str]


def describe_expiry(expiry: datetime, now: datetime, zone: ZoneInfo) -> str:
    """When a contract expires and how long that is from now."""
    left = expiry - now
    when = f"{LOCAL} {expiry.astimezone(zone):%m-%d %H:%M}"
    if left.total_seconds() <= 0:
        return f"{when} 已到期，等待结算"
    if left.days >= 1:
        remaining = f"{left.days} 天"
    else:
        remaining = f"{max(int(left.total_seconds() // 3600), 1)} 小时"
    return f"{when} 到期（剩 {remaining}）"


def _trend_lines(signal: TrendSignal, params: TrendParams) -> list[str]:
    up = signal.kind is OptionKind.CALL
    cross = "上穿" if up else "下穿"
    return [
        f"趋势：{'向上' if up else '向下'}"
        f"（{params.fast_days} 日均线 {signal.fast:,.0f} {cross} "
        f"{params.slow_days} 日均线 {signal.slow:,.0f}，现价 {signal.price:,.0f}）",
        f"期权贵不贵：波动率 {signal.volatility:.1%}，比过去一年里 {signal.rank:.0%} 的日子高"
        f"（低于 {params.max_rank:.0%} 才买）",
    ]


def buy(
    signal: TrendSignal,
    quote: OptionQuote,
    equity: Decimal | None,
    params: TrendParams,
    now: datetime,
    coin: str,
    zone: ZoneInfo,
) -> str:
    """A signal with the exact option to buy. Nothing is ordered."""
    contract = quote.contract
    call = contract.kind is OptionKind.CALL
    assert quote.ask is not None and quote.delta is not None
    each = premium_per_contract(quote.ask, contract)
    each_usd = each * signal.price
    lines = [
        f"📈 趋势信号 {signal.day:%Y-%m-%d}：买入{'看涨' if call else '看跌'}期权",
        *_trend_lines(signal, params),
        "",
        "买哪一张",
        f"合约：{contract.instrument_id}",
        f"行权价 {contract.strike:,.0f}，Delta {abs(quote.delta):.2f}",
        describe_expiry(contract.expiry, now, zone),
        f"卖一价 {quote.ask.normalize():f} {coin}，"
        f"每张 {each.normalize():f} {coin}（约 {each_usd:,.2f} U）",
        "",
        "买多少",
    ]
    if equity is not None and equity > 0:
        budget = equity * params.budget
        contracts = contracts_for_budget(budget, quote.ask, contract)
        lines.append(
            f"按账户 {equity:.4f} {coin} 的 {params.budget:.1%}："
            f"{contracts.normalize():f} 张，约花 {(contracts * each).normalize():f} {coin}"
        )
    per_budget = (BUDGET_USD / each_usd).to_integral_value(rounding=ROUND_DOWN)
    lines += [
        f"每 {BUDGET_USD:,} U 预算：约 {per_budget} 张",
        "",
        "买入后一直拿到到期，中途不加仓、不止损。亏损最多是付出的权利金。",
        "这只是提示，程序不会下单，买不买由你决定。",
    ]
    return "\n".join(lines)


def too_dear(signal: TrendSignal, params: TrendParams) -> str:
    return "\n".join(
        [
            f"📈 趋势掉头 {signal.day:%Y-%m-%d}：这次不买",
            *_trend_lines(signal, params),
            "期权现在偏贵，按规则跳过，等下一次掉头。",
        ]
    )


def no_contract(signal: TrendSignal, params: TrendParams) -> str:
    return "\n".join(
        [
            f"📈 趋势信号 {signal.day:%Y-%m-%d}：没有合适的合约",
            *_trend_lines(signal, params),
            f"规则要买，但 {params.min_days} 到 {params.max_days} 天后到期的合约里"
            "没有带卖价和 Delta 的，这次跳过。",
        ]
    )


def failed(day: date, reason: str) -> str:
    return f"⚠️ 趋势信号 {day:%Y-%m-%d} 没算出来\n今天不给结论，明天照常检查。\n原因：{reason}"


def report(
    seen: tuple[TrendSignal, datetime] | None,
    params: TrendParams,
    notice: Notice | None,
    data_failed: bool,
    next_at: datetime,
) -> dict[str, Any]:
    """The advisor's page (report.schema.json): the latest verdict, the two averages, how
    dear options are, what it waits for and the last notice it sent."""
    out: dict[str, Any] = {"version": 1, "next_at": utc(next_at)}
    if seen is None:
        if data_failed:
            return {
                **out,
                "summary": f"{ADVICE_ONLY}。数据没取到，还没有结论。",
                "state": "数据没取到",
            }
        return {**out, "summary": f"{ADVICE_ONLY}。刚启动，正在读取数据。", "state": "读取中"}
    signal, checked = seen
    up = signal.fast > signal.slow
    cheap = signal.rank < params.max_rank
    if notice is None:
        last = "还没有发过"
    else:
        day, verdict, symbol = notice
        last = f"{day:%m-%d} {f'建议买入 {symbol}' if symbol else VERDICTS[verdict]}"
    waiting = f"均线{'下穿' if up else '上穿'}" + ("" if cheap else "，并且期权变便宜")
    details = [
        f"{signal.day:%m-%d} 的结论：**{VERDICTS[signal.verdict]}**。",
        f"在等：{waiting}。",
        f"最近提示：{last}。",
        f"数据读取于 {{at: {utc(checked)}}}。",
    ]
    if data_failed:
        details.append("**最近一次检查没取到数据**，以上是之前的结论。")
    return {
        **out,
        "summary": (
            f"{ADVICE_ONLY}。{VERDICTS[signal.verdict]}。"
            f"趋势{'向上' if up else '向下'}，期权{'够便宜' if cheap else '偏贵'}。"
        ),
        "state": STATES[signal.verdict],
        "metrics": [
            {"name": "检查时的指数", "value": float(signal.price), "kind": "price", "unit": "USD"},
            {
                "name": f"{params.fast_days} 日均线",
                "value": signal.fast,
                "kind": "price",
                "unit": "USD",
            },
            {
                "name": f"{params.slow_days} 日均线",
                "value": signal.slow,
                "kind": "price",
                "unit": "USD",
            },
            {"name": "波动率", "value": signal.volatility, "kind": "percent"},
            {"name": "比过去一年多少日子高", "value": signal.rank, "kind": "percent"},
            {"name": "低于多少才买", "value": params.max_rank, "kind": "percent"},
        ],
        "details": [{"format": "markdown", "text": text} for text in details],
    }
