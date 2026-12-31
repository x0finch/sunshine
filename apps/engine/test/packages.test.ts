// The packages an agent reads as examples, run as the owner would run them.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readPackage } from "@sunshine/strategy/package";
import { typesOf } from "@sunshine/strategy/permissions";
import { folder, INSTRUMENT, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const PACKAGES = ["vol-watch", "call-buyer", "idea-desk", "sma-strike"];

test("each is whole, and compiles against the types its manifest gives", () => {
  for (const id of PACKAGES) {
    const read = readPackage(folder(id));
    if (!read.ok) throw new Error(`${id}: ${read.problems.join("\n")}`);
    // tsc reads the stored ones, so they must be what an agent is given.
    const stored = readFileSync(new URL(`../packages/${id}/types.d.ts`, import.meta.url), "utf8");
    expect(stored).toBe(typesOf(read.manifest));
  }
});

async function put(s: Stage, id: string): Promise<() => Json> {
  await s.done(s.approve(await s.submit(folder(id))));
  await s.until(() => s.front.find("strategy", id)?.state === "running");
  return () => s.front.find("strategy", id)!;
}
const press = (s: Stage, id: string, name: string, input: Json = {}): Promise<Json> =>
  s.ask("command", id, { name, value: input });

play("the watch says when volatility is high, once, and shows what it saw", async (s) => {
  await s.open();
  const run = await put(s, "vol-watch");
  await s.until(() => run().report.iv === 53);
  expect(run().overview).toEqual([
    { label: "平值波动率", value: 53, unit: "%" },
    { label: "现状", value: "正常", unit: "" },
  ]);
  expect(run().report.rows.length).toBeGreaterThan(1);
  s.okx.vol = 0.98;
  expect(await press(s, "vol-watch", "look")).toMatchObject(DONE);
  await s.until(() => run().report.level === "偏高");
  const high = `升到 ${run().report.iv}%`;
  await s.told(`期权波动率监控 BTC 平值波动率${high}\n超过了你设的 65%`);
  await press(s, "vol-watch", "look");
  expect(s.front.said.filter((t) => t.includes(high))).toHaveLength(1);
});

play("刷新 has a strategy do now what it does by the clock", async (s) => {
  await s.open();
  // Without its button: only the clock would have it look again, a minute from now.
  const files = folder("vol-watch");
  files["manifest.json"] = files["manifest.json"]!.replace(', "label": "马上检查"', "");
  await s.done(s.approve(await s.submit(files)));
  const run = (): Json => s.front.find("strategy", "vol-watch")!;
  await s.until(() => run().report.iv === 53);
  s.okx.vol = 0.98;
  expect(await press(s, "vol-watch", "look")).toMatchObject({ ok: false });
  expect(await press(s, "vol-watch", "callNow")).toMatchObject(DONE);
  await s.until(() => run().report.level === "偏高");
});

play("the watch logs that volatility fell back, once it is clearly under the limit", async (s) => {
  await s.open();
  const run = await put(s, "vol-watch");
  const looks = async (vol: number, iv: number): Promise<void> => {
    s.okx.vol = vol;
    expect(await press(s, "vol-watch", "look")).toMatchObject(DONE);
    await s.until(() => run().report.iv === iv);
  };
  await looks(0.98, 101);
  await s.until(() => run().report.level === "偏高");
  // A little under the limit of 65% it may be back up the next moment.
  await looks(0.61, 64);
  expect(run().report.level).toBe("偏高");
  await looks(0.5, 53);
  await s.logged("波动率回落到 53%");
  expect(run().report.level).toBe("正常");
  expect(s.front.log.filter((t) => t.includes("波动率回落到"))).toEqual(["波动率回落到 53%"]);
});

play("the buyer buys low, sells half when asked to and then the rest", async (s) => {
  await s.open();
  const run = await put(s, "call-buyer");
  const buy = await s.order("waiting");
  expect(buy.why).toBe("平值波动率 53%，低于你设的 55%。最多亏掉付的权利金。");
  expect(await press(s, "call-buyer", "close", { share: 100 })).toMatchObject(DONE);
  await s.told("BTC 看涨期权 没有平仓\n现在没有可以平的仓位");
  // It follows its order again after a restart.
  await s.crash();
  await s.up();
  expect(await s.sign(buy)).toMatchObject(DONE);
  await s.until(() => run().report.held && run().report.summary === "持仓中");
  const had = Number(run().report.held.size);
  expect(had).toBeGreaterThan(1);
  expect(await press(s, "call-buyer", "close", { share: 50 })).toMatchObject(DONE);
  const half = await s.order("waiting");
  expect(JSON.parse(half.shown.request.body)).toMatchObject({
    ...{ side: "sell", sz: String(Math.floor(had / 2)) },
  });
  expect(await s.sign(half)).toMatchObject(DONE);
  await s.until(() => run().report.held?.size === String(had - Math.floor(had / 2)));
  expect(await press(s, "call-buyer", "close", { share: 100 })).toMatchObject(DONE);
  expect(await s.sign(await s.order("waiting"))).toMatchObject(DONE);
  await s.until(() => run().report.held === null && run().report.summary === "等机会");
  expect(run().funds).toMatchObject({ metric: "funds", coin: "BTC" });
});

play("the desk keeps an agent to what the owner set", async (s) => {
  await s.open();
  const run = await put(s, "idea-desk");
  await s.told("Agent 期权分析师 第 1 版 第 1 稿 待审核");
  // It asks for a decision, and comes with what its author said of it.
  expect(s.front.of("notice").find((n) => n.message.what === "待审核")).toMatchObject({
    asks: true,
    message: {
      tone: "review",
      quote: { from: "claude 的说明", text: "测试" },
      open: { label: "去审核", path: "/versions/idea-desk@1" },
    },
  });
  const tell = (message: Json): Promise<Json> =>
    s.send(s.request("tell", "idea-desk", { action: "idea", message, from: "claude" }), null);
  const instrument = INSTRUMENT;
  await tell({ do: "buy", why: "太贵的", instrument, size: "9" });
  await s.until(() => run().report.ideas[0]?.result.includes("超过你设的"));
  await tell({ do: "buy", why: "波动率偏低", instrument, size: "1" });
  const o = await s.order("waiting");
  expect(o.why).toBe("claude：波动率偏低");
  await tell({ do: "buy", why: "再来一张", instrument, size: "1" });
  await s.until(() => run().report.ideas[0].result === "上一张单还没有结束");
  expect(s.okx.sent).toEqual([]);
  await s.crash();
  await s.up();
  expect(await s.sign(o)).toMatchObject(DONE);
  await s.until(() => run().report.held[instrument]?.worth);
  await tell({ do: "sell", why: "赚够了", instrument, size: "1" });
  expect(await s.sign(await s.order("waiting"))).toMatchObject(DONE);
  await s.until(
    () => !Object.keys(run().report.held).length && run().report.summary === "等 Agent",
  );
});
