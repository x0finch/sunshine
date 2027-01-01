// Watches the implied volatility of BTC options and says when it is high. It never trades.
import type { Reducer } from "sunshine";

const EXPIRIES = 4;
const STRIKES = 5;
const DAY = 86_400_000;

interface State {
  iv: number | null;
  level: "正常" | "偏高";
  spot: number;
  /** The expiry that `iv` is of. */
  month: string;
  strikes: number[];
  rows: { expiry: string; vols: (number | null)[] }[];
}
export const initial: State = {
  ...{ iv: null, level: "正常", spot: 0, month: "", strikes: [], rows: [] },
};

/** Options end at 08:00 UTC of the day in their name. */
const expiryOf = (day: string): number =>
  Date.UTC(2000 + Number(day.slice(0, 2)), Number(day.slice(2, 4)) - 1, Number(day.slice(4)), 8);
const named = (day: string): string => `${Number(day.slice(2, 4))} 月 ${Number(day.slice(4))} 日`;

export const reducer: Reducer<State> = async (state, action, ctx) => {
  // It looks as soon as it starts, and then at its times.
  if (action.type !== "look" && action.type !== "start") return;
  const left = (day: string): number => (expiryOf(day) - ctx.now.getTime()) / DAY;
  const tickers = await ctx.okx.readMarket({
    path: "/api/v5/market/index-tickers",
    query: { instId: "BTC-USD" },
  });
  const [index] = tickers as { idxPx: string }[];
  const summary = await ctx.okx.readMarket({
    path: "/api/v5/public/opt-summary",
    query: { instFamily: "BTC-USD" },
  });
  const options = summary as { instId: string; markVol: string }[];
  const spot = Number(index!.idxPx);
  // By expiry, then by strike.
  const vols = new Map<string, Map<number, number>>();
  for (const { instId, markVol } of options) {
    const [, , day, strike, right] = instId.split("-") as [string, string, string, string, string];
    if (right !== "C" || !(Number(markVol) > 0) || left(day) < 1) continue;
    if (!vols.has(day)) vols.set(day, new Map());
    vols.get(day)!.set(Number(strike), Math.round(Number(markVol) * 1000) / 10);
  }
  const days = [...vols.keys()].sort().slice(0, EXPIRIES);
  if (!days.length) return ctx.log("没有可用的期权行情");

  const month = days.reduce((a, b) => (Math.abs(left(b) - 30) < Math.abs(left(a) - 30) ? b : a));
  const near = [...vols.get(month)!.keys()].sort(
    (a, b) => Math.abs(a - spot) - Math.abs(b - spot) || a - b,
  );
  const iv = vols.get(month)!.get(near[0]!)!;
  state.iv = iv;
  state.spot = spot;
  state.month = named(month);
  state.strikes = near.slice(0, STRIKES).sort((a, b) => a - b);
  state.rows = days.map((d) => ({
    expiry: named(d),
    vols: state.strikes.map((s) => vols.get(d)!.get(s) ?? null),
  }));

  if (iv >= state.alertIv && state.level === "正常") {
    state.level = "偏高";
    ctx.notify(`BTC 平值波动率升到 ${iv}%`, `超过了你设的 ${state.alertIv}%`);
  }
  // A little below the limit, so a figure that hovers there does not ring again and again.
  if (iv < state.alertIv - 2 && state.level === "偏高") {
    state.level = "正常";
    ctx.log(`波动率回落到 ${iv}%`);
  }
};
