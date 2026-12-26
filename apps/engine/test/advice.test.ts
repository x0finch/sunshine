// The two strategies that only advise, in the whole engine. The figures they decide on are compared
// with those of the program they come from in the pull request.
import { expect } from "bun:test";
import { inDays } from "./okx.ts";
import { folder, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (s: Stage, clock: string): number =>
  Date.parse(`${s.now().toISOString().slice(0, 10)}T${clock}Z`);
const own = (s: Stage, id: string): Json => s.front.record("strategy", id);
const told = (s: Stage): string[] =>
  s.front.said.filter((t) => t.includes("提示 ") && !t.includes("第 1 版"));
const spoken = (when: number): string => {
  const day = new Date(when);
  return `${day.getUTCMonth() + 1} 月 ${day.getUTCDate()} 日`;
};

/** Approves it at this time of the day (UTC). */
async function begin(s: Stage, id: string, clock: string): Promise<void> {
  s.shift = (at(s, clock) - Date.now()) / 1000;
  await s.open();
  const files = folder(id);
  files["manifest.json"] = files["manifest.json"]!.replace('"every": 60', '"every": 1');
  await s.done(s.approve(await s.submit(files)));
}
const settled = (s: Stage, id: string, state: string): Promise<unknown> =>
  s.until(() => own(s, id)?.own === state);
/** A price that drifts a little one way and jumps the other before today's 09:00: the averages cross on this very day. */
function jump(s: Stage, to: number): (when: number) => number {
  const day = at(s, "09:00:00");
  return (when) =>
    when > day - DAY ? to : 100_000 + (Math.sign(100_000 - to) * (when - day)) / DAY;
}
const TREND = "trend-options";
const COLLAR = "collar";

play("a turn upwards while volatility is low names the call to buy, once", async (s) => {
  s.okx.equity = { BTC: ["0.5", "50000"] };
  s.okx.index = jump(s, 101_000);
  s.okx.dvol = (when) => (when >= at(s, "09:00:00") ? 40 : 50);
  await begin(s, TREND, "09:06");
  await settled(s, TREND, "buy");
  await s.told("趋势期权提示 建议买入看涨期权");
  const name = `BTC-USD-${inDays(10)}-100000-C`;
  const [message] = told(s);
  expect(message).toContain(`合约 ${name}，Delta 0.50，10 天后到期。`);
  expect(message).toContain("卖一价 0.05 BTC，每张 0.0005 BTC，约 50.50 U。");
  // 2.5% of half a coin is 0.0125, at 0.0005 a contract.
  expect(message).toContain("按账户 0.5000 BTC 的 2.5%：25 张，约 0.0125 BTC。");
  expect(message).toContain("每 1,000 U 预算约 19 张。");
  expect(message).toContain("亏损最多是付出的权利金。");
  expect(own(s, TREND).report).toMatchObject({
    ...{ contract: name, size: "25 张，约 0.0125 BTC", price: "$101,000", waiting: "均线下穿" },
    ...{
      volatility: "40.0%",
      cheap: "够便宜",
      last: `${spoken(s.now().getTime())} 建议买入看涨期权`,
    },
  });
  await Bun.sleep(2000);
  expect(told(s)).toHaveLength(1);
  expect(s.front.ids("order")).toEqual([]);
});

play("a turn downwards while volatility is high is told as one to skip", async (s) => {
  s.okx.index = jump(s, 99_000);
  s.okx.dvol = (when) => (when >= at(s, "09:00:00") ? 60 : 50);
  await begin(s, TREND, "09:06");
  await settled(s, TREND, "dear");
  await s.told("趋势期权提示 趋势掉头但期权偏贵，这次不买");
  expect(told(s)[0]).toContain("趋势向下：6 日均线");
  expect(folder(TREND)["ui.json"]).toContain("押错了最多亏掉这笔钱");
  expect(own(s, TREND).report).toMatchObject({ contract: "", waiting: "均线上穿，并且期权变便宜" });
});

play("a day without a turn, and a turn seen too late to act on, are only shown", async (s) => {
  s.okx.index = jump(s, 101_000);
  s.okx.dvol = (when) => (when >= at(s, "09:00:00") ? 40 : 50);
  await begin(s, TREND, "16:00");
  await settled(s, TREND, "buy");
  expect(own(s, TREND).report).toMatchObject({ contract: "", last: "还没有" });
  s.shift += (DAY - 6.9 * HOUR) / 1000;
  await settled(s, TREND, "quiet");
  expect(told(s)).toEqual([]);
});

play(
  "without the volatility the day is given up and told once, and the next goes on",
  async (s) => {
    s.okx.dvol = null;
    await begin(s, TREND, "09:06");
    await s.logged("503 from www.deribit.com");
    expect(own(s, TREND).own).toBe("loading");
    expect(told(s)).toEqual([]);
    s.shift += 46 * 60;
    await settled(s, TREND, "failed");
    await s.told("趋势期权提示 今天没算出来");
    s.okx.dvol = () => 50;
    s.shift += DAY / 1000;
    await settled(s, TREND, "quiet");
    expect(told(s)).toHaveLength(1);
  },
);

play("a price that stopped near its high is told once in two weeks", async (s) => {
  s.okx.crossed = 0;
  await begin(s, COLLAR, "09:08");
  await settled(s, COLLAR, "fired");
  await s.told("领口提示 价格在高位停住了，可以看看领口");
  const [message] = told(s);
  expect(message).toContain("离 4 年高点 100,000 有 +0.0%，近 30 天 +0.0%，贪婪指数 40，恐惧。");
  expect(message).toContain("这不是见顶信号");
  expect(message).toContain("此刻有 4 个不花钱的领口");
  const { report } = own(s, COLLAR);
  const expiry = `${Number(inDays(60).slice(2, 4))} 月 ${Number(inDays(60).slice(4))} 日`;
  expect(report.offers[0]).toEqual([
    ...[expiry, "94,000（-6%）", "120,000（+20%）", "0.05", "0.05", "0 BTC"],
  ]);
  expect(report.how).toContain("两边各 100 张");
  expect(folder(COLLAR)["ui.json"]).toContain("代价是涨过封顶价的部分赚不到");
  s.shift += DAY / 1000;
  await s.until(() => own(s, COLLAR).report.day.startsWith(spoken(s.now().getTime())));
  expect(told(s)).toHaveLength(1);
  s.shift += (13 * DAY) / 1000;
  await s.until(() => told(s).length === 2);
});

play("the collars are listed on request, without the mood, whatever the rule says", async (s) => {
  s.okx.mood = null;
  s.okx.index = (when) => (when < at(s, "00:00:00") - 40 * DAY ? 150_000 : 100_000);
  await begin(s, COLLAR, "16:00");
  await settled(s, COLLAR, "calm");
  expect(own(s, COLLAR).report).toMatchObject({ from_high: "-33.3%", mood: "没取到", count: 0 });
  s.okx.crossed = 0.001;
  expect(await s.command("offers", null, COLLAR)).toMatchObject({ ok: true });
  await s.until(() => own(s, COLLAR).report.count === 4);
  expect(own(s, COLLAR).report.offers[0].at(-1)).toBe("0.001 BTC");
  expect(told(s)).toEqual([]);
});

play("a public source is read by its own address and its own query alone", async (s) => {
  await s.up();
  const files = folder(COLLAR);
  files["strategy.ts"] = `export class Strategy {
    tick(ctx) {
      const tries = [
        ["https://api.alternative.me/fng/", { limit: "1", note: "0.5 BTC" }],
        ["https://api.alternative.me/fng/", { limit: "much" }],
        ["https://api.alternative.me/v2/ticker/", {}],
        ["https://example.com/", {}],
        ["https://api.alternative.me/fng/", { limit: "1" }],
      ];
      for (const [address, query] of tries)
        try { ctx.log("got " + ctx.read(address, query).data[0].value); }
        catch (e) { ctx.log("refused " + e.message); }
    }
  }`;
  await s.done(s.approve(await s.submit(files)));
  await s.logged("got 40");
  const refused = s.front.log.filter((l) => l.includes("refused"));
  expect(refused.slice(0, 4).map((l) => /note|limit|not allowed/.exec(l)?.[0])).toEqual([
    ...["note", "limit", "not allowed", "not allowed"],
  ]);
});
