"""Buys one BTC call about a month out when volatility is low, and sells it at a profit.

An example of a strategy that trades: every order waits for the owner's signature. It counts in
BTC, the coin these options are priced and settled in.
"""

from datetime import UTC, datetime
from decimal import ROUND_DOWN, Decimal


def plain(value):
    return f"{Decimal(value).normalize():f}"


def named(instrument):
    """BTC-USD-270121-100000-C as a person says it."""
    coin, _, day, strike, right = instrument.split("-")
    kind = {"C": "看涨", "P": "看跌"}[right]
    return f"{coin} {int(strike):,} {kind} {int(day[2:4])} 月 {int(day[4:])} 日"


class Strategy:
    def tick(self, ctx):
        market = self._market(ctx)
        if ctx.state == "watching":
            self._maybe_buy(ctx, market)
        elif ctx.state == "holding":
            self._maybe_sell(ctx)
        self._show(ctx, market)

    def command(self, ctx, name, value):
        if name == "close_now" and ctx.state == "holding":
            self._sell(ctx, "你点了“立即平仓”。")

    def order(self, ctx, order):
        filled = order["state"] == "filled"
        if ctx.state == "opening":
            if filled:
                asked = ctx.memory["asked"]
                ctx.memory["held"] = asked
                ctx.memory["cost"] = asked["cost"]
            ctx.memory["quiet_until"] = ctx.now.timestamp() + 3600
            ctx.move("bought" if filled else "gave_up")
        elif ctx.state == "closing":
            if filled:
                banked = Decimal(ctx.memory.get("banked", "0")) + Decimal(ctx.memory["gain"])
                ctx.memory["banked"] = plain(banked)
                del ctx.memory["held"]
            ctx.memory["quiet_until"] = ctx.now.timestamp() + 3600
            ctx.move("sold" if filled else "kept")

    def _market(self, ctx):
        spot = Decimal(
            ctx.read("/api/v5/market/index-tickers", instId="BTC-USD")["data"][0]["idxPx"]
        )
        calls = {}
        for row in ctx.read("/api/v5/public/opt-summary", instFamily="BTC-USD")["data"]:
            _, _, day, strike, right = row["instId"].split("-")
            expiry = datetime.strptime(day + "08", "%y%m%d%H").replace(tzinfo=UTC)
            left = (expiry - ctx.now).total_seconds() / 86400
            if right == "C" and left > 7 and float(row["markVol"] or 0) > 0:
                far = (abs(left - 30), abs(int(strike) - spot))
                calls[row["instId"]] = (far, round(float(row["markVol"]) * 100, 1))
        near = min(calls, key=lambda k: calls[k][0]) if calls else None
        return {"spot": spot, "instrument": near, "iv": calls[near][1] if near else None}

    def _price(self, ctx, instrument, side):
        """The best price for one BTC, in BTC; None without a quote."""
        quote = Decimal(ctx.read("/api/v5/market/ticker", instId=instrument)["data"][0][side] or 0)
        return quote if quote > 0 else None

    def _size_of_one(self, ctx, instrument):
        family = "-".join(instrument.split("-")[:2])
        query = {"instType": "OPTION", "instFamily": family, "instId": instrument}
        row = ctx.read("/api/v5/public/instruments", **query)["data"][0]
        return Decimal(row["ctVal"]) * Decimal(row["ctMult"]), Decimal(row["lotSz"])

    def _maybe_buy(self, ctx, market):
        quiet = ctx.now.timestamp() < ctx.memory.get("quiet_until", 0)
        if quiet or ctx.orders or not ctx.opens or market["iv"] is None:
            return
        if market["iv"] >= ctx.params["buy_below"]:
            return
        instrument = market["instrument"]
        price = self._price(ctx, instrument, "askPx")
        if price is None:
            return
        unit, lot = self._size_of_one(ctx, instrument)
        lots = (Decimal(str(ctx.params["budget"])) / (price * unit * lot)).quantize(
            Decimal(1), ROUND_DOWN
        )
        if lots < 1:
            return
        size = lots * lot
        order = {
            "instrument": instrument,
            "side": "buy",
            "size": str(size),
            "price": plain(price),
        }
        ctx.propose(
            "open",
            order,
            f"平值波动率 {market['iv']}%，低于你设的 {ctx.params['buy_below']}%。",
            30,
        )
        ctx.memory["asked"] = {
            "instrument": instrument,
            "size": str(size),
            "unit": str(unit),
            "cost": plain(price * size * unit),
        }
        ctx.move("proposed")

    def _value(self, ctx):
        """The price it could be sold at and what that brings; both None without a quote."""
        held = ctx.memory["held"]
        price = self._price(ctx, held["instrument"], "bidPx")
        return price, None if price is None else price * Decimal(held["size"]) * Decimal(
            held["unit"]
        )

    def _maybe_sell(self, ctx):
        if ctx.now.timestamp() < ctx.memory.get("quiet_until", 0) or ctx.orders:
            return
        _, value = self._value(ctx)
        if value is None:
            return
        gain = value / Decimal(ctx.memory["cost"]) * 100 - 100
        if gain >= ctx.params["take_profit"]:
            self._sell(ctx, f"已经赚了 {gain:.0f}%，达到你设的止盈 {ctx.params['take_profit']}%。")

    def _sell(self, ctx, why):
        price, value = self._value(ctx)
        if price is None or ctx.orders:
            ctx.notify("现在没有买价，平仓单提不出来")
            return
        held = ctx.memory["held"]
        order = {
            "instrument": held["instrument"],
            "side": "sell",
            "size": held["size"],
            "price": plain(price),
        }
        ctx.propose("close", order, why, 15)
        ctx.memory["gain"] = plain(value - Decimal(ctx.memory["cost"]))
        ctx.move("proposed_close")

    def _show(self, ctx, market):
        funds, rows = self._put_in(ctx), []
        if "held" in ctx.memory:
            held, cost = ctx.memory["held"], Decimal(ctx.memory["cost"])
            _, value = self._value(ctx)
            now = "没有买价" if value is None else f"{plain(value)} BTC"
            rows.append([named(held["instrument"]), held["size"], f"{plain(cost)} BTC", now])
            funds = None if value is None else funds + value - cost
        ctx.report(
            price=f"${market['spot']:,.0f}",
            position=rows,
        )
        # Without a price for what it holds, what it has is not known: the last figure stands.
        if funds is not None:
            ctx.metric("funds", funds)
        if market["iv"] is not None:
            ctx.metric("iv", market["iv"])

    def _put_in(self, ctx):
        return Decimal(str(ctx.params["capital"])) + Decimal(ctx.memory.get("banked", "0"))
