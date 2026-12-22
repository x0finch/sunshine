"""Watches the implied volatility of BTC options and says when it is high. It never trades."""

from datetime import UTC, datetime

EXPIRIES, STRIKES = 4, 5


class Strategy:
    def tick(self, ctx):
        spot = float(ctx.read("/api/v5/market/index-tickers", instId="BTC-USD")["data"][0]["idxPx"])
        rows = ctx.read("/api/v5/public/opt-summary", instFamily="BTC-USD")["data"]
        vols = {}
        for row in rows:
            _, _, day, strike, right = row["instId"].split("-")
            if right == "C" and float(row["markVol"] or 0) > 0:
                vols[(day, int(strike))] = round(float(row["markVol"]) * 100, 1)
        days = sorted({day for day, _ in vols if self._left(ctx, day) >= 1})[:EXPIRIES]
        if not days:
            ctx.log("没有可用的期权行情")
            return
        month = min(days, key=lambda day: abs(self._left(ctx, day) - 30))
        near = sorted({s for d, s in vols if d == month}, key=lambda s: abs(s - spot))
        atm, strikes = near[0], sorted(near[:STRIKES])
        iv = vols[(month, atm)]
        ctx.report(
            iv=f"{iv}%",
            price=f"${spot:,.0f}",
            expiry=self._name(month),
            strikes=[f"{s // 1000}k" for s in strikes],
            expiries=[self._name(d) for d in days],
            cells=[
                [x, y, vols[(d, s)]]
                for y, d in enumerate(days)
                for x, s in enumerate(strikes)
                if (d, s) in vols
            ],
        )
        ctx.metric("iv", iv)
        limit = ctx.params["alert_iv"]
        if iv >= limit and ctx.move("rose"):
            ctx.notify(f"BTC 平值波动率升到 {iv}%，超过了 {limit}%")
        # A little below the limit, so a figure that hovers there does not ring again and again.
        elif iv < limit - 2 and ctx.move("fell"):
            ctx.log(f"波动率回落到 {iv}%")

    def command(self, ctx, name, value):
        if name == "check":
            self.tick(ctx)

    def _left(self, ctx, day):
        expiry = datetime.strptime(day + "08", "%y%m%d%H").replace(tzinfo=UTC)
        return (expiry - ctx.now).total_seconds() / 86400

    def _name(self, day):
        return f"{int(day[2:4])} 月 {int(day[4:6])} 日"
