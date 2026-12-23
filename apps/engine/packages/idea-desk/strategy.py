"""An agent's desk: the agent decides, this code keeps it to what the owner set.

It hears {"do": "nothing" | "buy" | "sell", "why": "...", "instrument": "BTC-USD-...-C",
"size": "1"}. It buys only BTC options, within the budget and the day's count, and sells only
what it holds. It counts in BTC, the coin these options are priced and settled in.
"""

from decimal import Decimal


def plain(value):
    return f"{Decimal(value).normalize():f}"


def named(instrument):
    """BTC-USD-270121-100000-C as a person says it."""
    coin, _, day, strike, right = instrument.split("-")
    kind = {"C": "看涨", "P": "看跌"}[right]
    return f"{coin} {int(strike):,} {kind} {int(day[2:4])} 月 {int(day[4:])} 日"


class Strategy:
    def hear(self, ctx, sender, message):
        why = str(message.get("why", "")).strip()[:300]
        if not why:
            ctx.log(f"{sender} 没有说理由，没有理会")
            return
        action = message.get("do")
        try:
            if action == "nothing":
                result = "不动"
            elif action in ("buy", "sell"):
                result = self._propose(ctx, action, message, f"{sender}：{why}")
            else:
                result = f"看不懂：{action}"
        # The platform's own refusal is an exception too; the agent reads why in the table.
        except Exception as e:
            result = f"没有提单：{e}"
        ideas = ctx.memory.get("ideas", [])
        ctx.memory["ideas"] = [[why, result], *ideas][:20]
        ctx.log(f"{sender}：{why}（{result}）")
        self.tick(ctx)

    def order(self, ctx, order):
        asked = ctx.memory.pop("asked", None)
        if order["state"] == "filled" and asked:
            held = ctx.memory.setdefault("held", {})
            name, size, paid = asked["instrument"], Decimal(asked["size"]), Decimal(asked["cost"])
            had = held.get(name, {"size": "0", "cost": "0"})
            before, cost = Decimal(had["size"]), Decimal(had["cost"])
            if asked["do"] == "buy":
                held[name] = {"size": plain(before + size), "cost": plain(cost + paid)}
            else:
                sold = cost * size / before
                banked = Decimal(ctx.memory.get("banked", "0")) + paid - sold
                ctx.memory["banked"] = plain(banked)
                held[name] = {"size": plain(before - size), "cost": plain(cost - sold)}
                if before <= size:
                    del held[name]
        ctx.move("ended")
        self.tick(ctx)

    def tick(self, ctx):
        funds = Decimal(str(ctx.params["capital"])) + Decimal(ctx.memory.get("banked", "0"))
        rows = []
        for name, had in ctx.memory.get("held", {}).items():
            price, unit = self._price(ctx, name, "bidPx")
            value = None if price is None else price * unit * Decimal(had["size"])
            now = "没有买价" if value is None else f"{plain(value)} BTC"
            rows.append([named(name), had["size"], f"{plain(had['cost'])} BTC", now])
            known = funds is not None and value is not None
            funds = funds + value - Decimal(had["cost"]) if known else None
        ctx.report(today=self._today(ctx), ideas=ctx.memory.get("ideas", []), position=rows)
        # Without a price for what it holds, what it has is not known: the last figure stands.
        if funds is not None:
            ctx.metric("funds", funds)

    def _today(self, ctx):
        day, count = ctx.memory.get("count", ["", 0])
        return count if day == ctx.now.date().isoformat() else 0

    def _price(self, ctx, instrument, side):
        """The best price of one BTC in BTC, and how many BTC one contract is."""
        quote = ctx.read("/api/v5/market/ticker", instId=instrument)["data"][0][side]
        family = "-".join(instrument.split("-")[:2])
        query = {"instType": "OPTION", "instFamily": family, "instId": instrument}
        row = ctx.read("/api/v5/public/instruments", **query)["data"][0]
        price = Decimal(quote or 0)
        return (price if price > 0 else None), Decimal(row["ctVal"]) * Decimal(row["ctMult"])

    def _propose(self, ctx, action, message, why):
        instrument, size = str(message["instrument"]), Decimal(str(message["size"]))
        if not instrument.startswith("BTC-USD-"):
            return "只做 BTC 的币本位期权"
        if self._today(ctx) >= ctx.params["per_day"]:
            return "今天提的单够多了"
        price, unit = self._price(ctx, instrument, "askPx" if action == "buy" else "bidPx")
        if price is None:
            return "这个合约现在没有报价"
        cost = price * unit * size
        if action == "buy" and cost > Decimal(str(ctx.params["budget"])):
            return f"要花 {plain(cost)} BTC，超过你设的 {ctx.params['budget']} BTC"
        order = {
            "instrument": instrument,
            "side": action,
            "size": str(size),
            "price": plain(price),
        }
        id = ctx.propose("open" if action == "buy" else "close", order, why, 30)
        asked = {"do": action, "instrument": instrument, "size": str(size), "cost": plain(cost)}
        ctx.memory["asked"] = asked
        ctx.memory["count"] = [ctx.now.date().isoformat(), self._today(ctx) + 1]
        ctx.move("proposed")
        return f"提了 #{id}"
