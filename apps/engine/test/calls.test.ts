// What is kept of each call into a strategy, for the owner to look back at: why it came, what was
// read for it, what it did, how it ended; and never a key.
import { expect } from "bun:test";
import type { RunRecord } from "@sunshine/shared/records";
import { READ, TRADE } from "./okx.ts";
import { doer, play, type Stage } from "./stage.ts";

const DONE = { ok: true };
const runs = (s: Stage): RunRecord[] => s.front.of("run") as RunRecord[];
const last = (s: Stage): RunRecord => runs(s).at(-1)!;
const INDEX = `{ path: "/api/v5/market/index-tickers", query: { instId: "BTC-USD" } }`;
const POSITIONS = `{ path: "/api/v5/account/positions" }`;

play(
  "V3 each call is kept: by its time, a button, an order that ended and a restart",
  async (s) => {
    const on = `{ tick(state, action, ctx) { ctx.log("看了一眼"); }, buy: undefined }`;
    await s.trading(doer({ on }));
    s.shift += 60;
    await s.until(() => runs(s).some((r) => r.title === "tick" && r.last === "看了一眼"));
    expect(await s.press("buy", { size: 1 })).toMatchObject(DONE);
    const o = await s.order("waiting");
    await s.ask("rejectOrder", o.id);
    await s.until(() => runs(s).some((r) => r.title === `订单 #${o.id} 结束`));
    await s.crash();
    await s.up();
    await s.until(() => runs(s).filter((r) => r.title === "启动").length === 2);
    const tick = runs(s).find((r) => r.title === "tick")!;
    expect(tick).toMatchObject({ strategy: "trader", end: "done", last: "看了一眼" });
    expect(tick.steps[0]).toEqual({ kind: "why", text: "时间表到点" });
    const buy = runs(s).find((r) => r.title === "买")!;
    expect(buy.steps).toContainEqual({ kind: "why", text: "你按了 买" });
    expect(buy.steps).toContainEqual({ kind: "order", id: o.id });
    const ended = runs(s).find((r) => r.title === `订单 #${o.id} 结束`)!;
    expect(ended.steps[0]).toEqual({ kind: "why", text: `订单 #${o.id} 没有发出` });
  },
);

play("V4 a call is kept step by step, in the order they happened", async (s) => {
  const on = `{ async look(state, action, ctx) {
    ctx.log("先看行情");
    for (let i = 0; i < 8; i++) await ctx.okx.readMarket(${INDEX});
    await ctx.okx.readAccount(${POSITIONS});
    state.note = "看过了";
    ctx.notify("看完了");
    ctx.log("没有要做的");
  } }`;
  await s.trading(doer({ on }));
  expect(await s.press("look")).toMatchObject(DONE);
  await s.until(() => runs(s).some((r) => r.title === "看"));
  const look = runs(s).find((r) => r.title === "看")!;
  const kinds: string[] = look.steps.map((x) => x.kind);
  expect(kinds).toEqual(["why", "log", "read", "read", "notice", "log", "state"]);
  const [, , market, account] = look.steps as [unknown, unknown, Json, Json];
  // Reads of one tool one after another are one step.
  expect(market).toMatchObject({ tool: "okx.readMarket", left: 0 });
  expect(market.reads).toHaveLength(8);
  expect(market.reads[0]).toMatchObject({
    ok: true,
    asked: expect.stringContaining("index-tickers"),
  });
  expect(market.reads[0].answer).toContain("idxPx");
  expect(account.tool).toBe("okx.readAccount");
  expect(look.steps.at(-1)).toEqual({ kind: "state", label: "现状", from: "刚开始", to: "看过了" });
  expect(look.last).toBe("没有要做的");
});

play(
  "V5 one that fails keeps each step until then and says why: raised, no answer, too late",
  async (s) => {
    const on = `{
    async look(state, action, ctx) { ctx.log("读账户"); await ctx.okx.readAccount(${POSITIONS}); throw new Error("算错了"); },
    async sell(state, action, ctx) { ctx.log("读账户"); await ctx.okx.readAccount(${POSITIONS}); },
    async exit(state, action, ctx) { ctx.log("开始等"); for (;;); },
  }`;
    await s.trading(doer({ on }));
    await s.press("look");
    await s.until(() => runs(s).some((r) => r.title === "看"));
    const raised = runs(s).find((r) => r.title === "看")!;
    expect(raised).toMatchObject({ end: "failed", last: "Error: 算错了" });
    expect(raised.steps.map((x) => x.kind)).toEqual(["why", "log", "read", "error"]);
    // The exchange gives no answer: it is refused to the strategy, which did not catch it.
    s.okx.accountCode = "50013";
    await s.press("sell");
    await s.until(() => runs(s).some((r) => r.title === "卖"));
    const refused = runs(s).find((r) => r.title === "卖")!;
    expect(refused.end).toBe("failed");
    expect((refused.steps[2] as Json).reads[0].ok).toBe(false);
    // It does not answer in time: what it said until then is kept all the same.
    await s.press("exit");
    await s.until(() => runs(s).some((r) => r.title === "退出"), 30);
    const late = runs(s).find((r) => r.title === "退出")!;
    expect(late).toMatchObject({ end: "failed", last: expect.stringContaining("in time") });
    expect(late.steps.map((x) => x.kind)).toEqual(["why", "log", "error"]);
  },
  { pace: { call: 2 } },
);

play("V5 a call the engine stopped in is kept as cut short, not as running", async (s) => {
  const on = `{ tick(state, action, ctx) { ctx.log("做到一半"); for (;;); } }`;
  await s.trading(doer({ on }));
  s.shift += 60;
  // Counted as begun where it is kept, and never ended.
  const kept = () => s.front.kept.get("strategyRun/trader")?.thing as Json | undefined;
  await s.until(() => kept()?.data.calling !== undefined);
  await s.crash();
  await s.up();
  await s.until(() => runs(s).some((r) => r.end === "cut"));
  expect(runs(s).find((r) => r.end === "cut")).toMatchObject({
    ...{ title: "tick", last: "引擎在运行中停了", took: 0 },
    steps: [{ kind: "why", text: "时间表到点" }],
  });
  // Its time is still due, so it is tried again, and hangs again. Stopped in that one, the next
  // engine keeps it cut short too: one each, neither said twice.
  const first = runs(s).find((r) => r.end === "cut")!.at;
  await s.until(() => {
    const calling = kept()?.data.calling as { at: string } | undefined;
    return calling !== undefined && calling.at !== first;
  });
  await s.crash();
  await s.up();
  await s.until(() => runs(s).filter((r) => r.title === "启动").length >= 3);
  const cut = runs(s).filter((r) => r.end === "cut");
  expect(cut).toHaveLength(2);
  expect(new Set(cut.map((r) => r.at)).size).toBe(2);
});
play(
  "V5 a call that failed is not also kept as cut short when the engine starts again",
  async (s) => {
    const on = `{ async exit(state, action, ctx) { ctx.log("开始等"); for (;;); } }`;
    await s.trading(doer({ on }));
    await s.press("exit");
    await s.until(() => runs(s).some((r) => r.title === "退出"), 30);
    await s.crash();
    await s.up();
    await s.until(() => runs(s).filter((r) => r.title === "启动").length >= 2);
    expect(
      runs(s)
        .filter((r) => r.title === "退出")
        .map((r) => r.end),
    ).toEqual(["failed"]);
  },
  { pace: { call: 2 } },
);

play("V6 what was read is kept within bounds, and never a key", async (s) => {
  const on = `{ async look(state, action, ctx) {
    for (let i = 0; i < 25; i++) await ctx.okx.readMarket(${INDEX});
    for (let i = 0; i < 45; i++) ctx.log("第 " + i + " 行");
  } }`;
  await s.trading(doer({ on }));
  await s.press("look");
  await s.until(() => runs(s).some((r) => r.title === "看"));
  const look = last(s);
  // At most 20 reads of one tool in a row and 40 steps; what is left out is counted.
  expect((look.steps[1] as Json).reads).toHaveLength(20);
  expect((look.steps[1] as Json).left).toBe(5);
  expect(look.steps).toHaveLength(40);
  expect(look.left).toBe(7);
  // No key, secret, passphrase or signature of the exchange is anywhere in what is kept.
  await s.buy();
  await s.sign(await s.order("waiting"));
  await s.order("filled");
  await s.until(() => runs(s).some((r) => r.title.startsWith("订单")));
  const all = JSON.stringify(runs(s));
  for (const secret of [READ, TRADE].flatMap((k) => [k.key, k.secret, k.passphrase]))
    expect(all).not.toContain(secret);
  expect(all).not.toMatch(/OK-ACCESS|signature/i);
});

type Json = Record<string, any>;

const HANGS = `{ tick(state, action, ctx) { ctx.log("做到一半"); for (;;); } }`;
const keptOf = (s: Stage) => s.front.kept.get("strategyRun/trader")?.thing as Json | undefined;

play(
  "a version approved while a call runs stays approved: the call ends cut short and nothing of before comes back",
  async (s) => {
    await s.trading(doer({ on: HANGS }));
    s.shift += 60;
    await s.until(() => keptOf(s)?.data.calling !== undefined);
    const v2 = await s.put(doer({ on: `{ tick(state, action, ctx) { ctx.log("第二版"); } }` }));
    await s.until(() => runs(s).some((r) => r.version === v2 && r.title === "启动"));
    expect(keptOf(s)!.data.version).toBe(v2);
    expect(runs(s).find((r) => r.title === "tick")).toMatchObject({
      end: "cut",
      version: "trader@1",
    });
    s.shift += 60;
    await s.logged("第二版");
  },
  { pace: { call: 60 } },
);

play(
  "taken off while a call runs, it keeps no timetable",
  async (s) => {
    await s.trading(doer({ on: HANGS }));
    s.shift += 60;
    await s.until(() => keptOf(s)?.data.calling !== undefined);
    expect(await s.command("takeOff")).toMatchObject(DONE);
    await s.until(() => s.trader.state === "off" && keptOf(s)?.data.calling === undefined);
    expect(keptOf(s)!.data.timetable).toBeUndefined();
  },
  { pace: { call: 60 } },
);

play(
  "a button pressed while a call fails is not lost",
  async (s) => {
    await s.trading(doer({ on: HANGS }));
    s.shift += 60;
    await s.until(() => keptOf(s)?.data.calling !== undefined);
    const asked = s.press("look");
    await s.until(() => runs(s).some((r) => r.title === "tick" && r.end === "failed"), 30);
    expect(await asked).toMatchObject(DONE);
    expect(runs(s).some((r) => r.title === "看")).toBe(true);
  },
  { pace: { call: 2 } },
);
