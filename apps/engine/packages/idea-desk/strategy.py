"""An agent's desk: the agent decides, this code keeps it to what the owner set.

It hears {"do": "nothing" | "buy" | "sell", "why": "...", "instrument": "BTC-USD-...-C",
"size": "1"}. It buys only options, within the budget and the day's count, and sells only what
it holds.
"""

from decimal import ROUND_HALF_UP, Decimal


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
            name, size, cost = asked["instrument"], Decimal(asked["size"]), asked["cost"]
            had = held.get(name, {"size": "0", "cost": 0})
            if asked["do"] == "buy":
                total = Decimal(had["size"]) + size
                held[name] = {"size": str(total), "cost": had["cost"] + cost}
            else:
                left = Decimal(had["size"]) - size
                share = float(left / Decimal(had["size"]))
                held[name] = {"size": str(left), "cost": had["cost"] * share}
                if left <= 0:
                    del held[name]
        ctx.move("ended")
        self.tick(ctx)

    def tick(self, ctx):
        rows, pnl = [], 0.0
        for name, had in ctx.memory.get("held", {}).items():
            price, unit = self._price(ctx, name, "bidPx")
            value = float((price or 0) * unit * Decimal(had["size"]))
            pnl += value - had["cost"]
            rows.append([name, had["size"], f"${had['cost']:.2f}", f"${value:.2f}"])
        ctx.report(
            pnl=round(pnl, 2),
            today=self._today(ctx),
            ideas=ctx.memory.get("ideas", []),
            position=rows,
        )
        ctx.metric("pnl", round(pnl, 2))

    def _today(self, ctx):
        day, count = ctx.memory.get("count", ["", 0])
        return count if day == ctx.now.date().isoformat() else 0

    def _price(self, ctx, instrument, side):
        """The best price of one coin in dollars, and how many coins one contract is."""
        coin = instrument.split("-")[0]
        spot = ctx.read("/api/v5/market/index-tickers", instId=f"{coin}-USD")["data"][0]["idxPx"]
        quote = ctx.read("/api/v5/market/ticker", instId=instrument)["data"][0][side]
        family = "-".join(instrument.split("-")[:2])
        query = {"instType": "OPTION", "instFamily": family, "instId": instrument}
        row = ctx.read("/api/v5/public/instruments", **query)["data"][0]
        unit = Decimal(row["ctVal"]) * Decimal(row["ctMult"])
        price = (Decimal(quote or 0) * Decimal(spot)).quantize(Decimal(1), ROUND_HALF_UP)
        return (price if price > 0 else None), unit

    def _propose(self, ctx, action, message, why):
        instrument, size = str(message["instrument"]), Decimal(str(message["size"]))
        if self._today(ctx) >= ctx.params["per_day"]:
            return "今天提的单够多了"
        price, unit = self._price(ctx, instrument, "askPx" if action == "buy" else "bidPx")
        if price is None:
            return "这个合约现在没有报价"
        cost = float(price * unit * size)
        if action == "buy" and cost > ctx.params["budget"]:
            return f"要花 ${cost:.0f}，超过你设的 ${ctx.params['budget']}"
        order = {
            "instrument": instrument,
            "side": action,
            "size": str(size),
            "price_usd": str(price),
        }
        id = ctx.propose("open" if action == "buy" else "close", order, why, 30)
        asked = {"do": action, "instrument": instrument, "size": str(size), "cost": cost}
        ctx.memory["asked"] = asked
        ctx.memory["count"] = [ctx.now.date().isoformat(), self._today(ctx) + 1]
        ctx.move("proposed")
        return f"提了 #{id}"
