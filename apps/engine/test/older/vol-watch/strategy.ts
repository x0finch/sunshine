// Watches the implied volatility of BTC options and says when it is high. It never trades.
import type { Context } from "sunshine";

const EXPIRIES = 4;
const STRIKES = 5;
const DAY = 86_400_000;

/** Options end at 08:00 UTC of the day in their name. */
const expiryOf = (day: string): number =>
  Date.UTC(2000 + Number(day.slice(0, 2)), Number(day.slice(2, 4)) - 1, Number(day.slice(4)), 8);
const named = (day: string): string => `${Number(day.slice(2, 4))} 月 ${Number(day.slice(4))} 日`;

export class Strategy {
  tick(ctx: Context): void {
    const left = (day: string): number => (expiryOf(day) - ctx.now.getTime()) / DAY;
    const spot = Number(
      ctx.read("/api/v5/market/index-tickers", { instId: "BTC-USD" }).data[0].idxPx,
    );
    // By expiry, then by strike.
    const vols = new Map<string, Map<number, number>>();
    for (const row of ctx.read("/api/v5/public/opt-summary", { instFamily: "BTC-USD" }).data) {
      const [, , day, strike, right] = row.instId.split("-");
      if (right !== "C" || !(Number(row.markVol) > 0) || left(day) < 1) continue;
      if (!vols.has(day)) vols.set(day, new Map());
      vols.get(day)!.set(Number(strike), Math.round(Number(row.markVol) * 1000) / 10);
    }
    const days = [...vols.keys()].sort().slice(0, EXPIRIES);
    if (!days.length) return ctx.log("没有可用的期权行情");

    const month = days.reduce((a, b) => (Math.abs(left(b) - 30) < Math.abs(left(a) - 30) ? b : a));
    const near = [...vols.get(month)!.keys()].sort(
      (a, b) => Math.abs(a - spot) - Math.abs(b - spot) || a - b,
    );
    const strikes = near.slice(0, STRIKES).sort((a, b) => a - b);
    const iv = vols.get(month)!.get(near[0]!)!;
    ctx.report({
      price: `$${Math.round(spot).toLocaleString("en-US")}`,
      expiry: named(month),
      strikes: strikes.map((s) => `${Math.floor(s / 1000)}k`),
      expiries: days.map(named),
      cells: days.flatMap((d, y) =>
        strikes.flatMap((s, x) => {
          const vol = vols.get(d)!.get(s);
          return vol === undefined ? [] : [[x, y, vol]];
        }),
      ),
    });
    ctx.metric("iv", iv);
    const limit = ctx.params.alert_iv;
    if (iv >= limit && ctx.move("rose"))
      ctx.notify(`BTC 平值波动率升到 ${iv}%`, `超过了你设的 ${limit}%`);
    // A little below the limit, so a figure that hovers there does not ring again and again.
    else if (iv < limit - 2 && ctx.move("fell")) ctx.log(`波动率回落到 ${iv}%`);
  }

  command(ctx: Context, name: string): void {
    if (name === "check") this.tick(ctx);
  }
}
