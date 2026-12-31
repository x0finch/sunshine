// A strategy as a reducer: what the engine sends it, what it keeps of it and what it lets it change.
import { expect } from "bun:test";
import { doer, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const report = (s: Stage): Json => s.trader.report as Json;
const seen = (s: Stage): unknown[] => report(s).seen as unknown[];

play("it is sent what happens, and its state is shown as it left it", async (s) => {
  await s.trading(doer());
  await s.until(() => report(s).ticks >= 2);
  expect(s.trader).toMatchObject({
    ...{ kind: "agent", trades: true, params: { size: 1 } },
    funds: { metric: "funds", coin: "BTC", now: 0.02 },
    overview: [
      { label: "权益", value: 0.02, unit: "BTC" },
      { label: "现状", value: "刚开始", unit: "" },
    ],
  });
  expect(await s.press("buy", { size: 2 })).toMatchObject({
    ok: true,
    text: "已提出 #1001，还要你签名",
  });
  const o = await s.order("waiting");
  expect(o.shown.request.body).toContain('"sz":"2"');
  expect(await s.sign(o)).toMatchObject(DONE);
  await s.until(() => seen(s).length);
  expect(seen(s)).toEqual([["1001", "open", "filled"]]);
  expect(await s.ask("setParams", "trader", { params: { size: 3 } })).toMatchObject(DONE);
  await s.until(() => seen(s).length === 2);
  expect(seen(s)[1]).toEqual(["set", "size", 3]);
});

play("a button takes what its manifest says and nothing else", async (s) => {
  await s.trading(doer());
  for (const [input, why] of [
    [{}, "没有说“数量”是多少"],
    [{ size: 9 }, "“数量”的这个值不在允许的范围里"],
    [{ size: 1.5 }, "“数量”的这个值不在允许的范围里"],
    [{ size: 1, price: 2 }, "这个按钮不要 price"],
  ] as const)
    expect(await s.press("buy", input)).toMatchObject({ ok: false, text: why });
  // Neither what comes by itself nor what an agent says is a button.
  for (const name of ["tick", "idea", "orderEnded", "set"])
    expect(await s.press(name)).toMatchObject({ ok: false, text: "这个策略没有这个指令" });
  expect(s.front.ids("order")).toEqual([]);
});

play("an agent reaches only the actions that are for one", async (s) => {
  await s.trading(doer());
  const tell = (action: string): Promise<Json> => {
    const message = { text: "看涨" };
    return s.send(s.request("tell", "trader", { action, message, from: "claude" }), null);
  };
  expect((await tell("buy")).text).toBe("it hears an agent only by these actions: idea");
  expect(await tell("idea")).toMatchObject(DONE);
  await s.until(() => seen(s).length);
  expect(seen(s)).toEqual([["claude", "看涨"]]);
  expect(s.front.ids("order")).toEqual([]);
});

play(
  "what only the owner changes stays as it is, and nothing else of that call counts",
  async (s) => {
    const on = `{ async look(state, action, ctx) {
    state.note = "改过"; ctx.notify("不该听到"); await ctx.okx.proposeOrder({ kind: "open", order: order("buy", "1"), why: "测试" }); state.size = 3;
  }, sell(state) { state.note = "改过"; throw new Error("坏了"); } }`;
    await s.trading(doer({ on }));
    expect(await s.press("look")).toMatchObject({ ok: false });
    await s.logged("“大小”只有管理员能改，这次做的都不算");
    expect(await s.press("sell")).toMatchObject({ ok: false });
    await s.logged("坏了");
    const { ticks } = report(s);
    await s.until(() => report(s).ticks > ticks);
    expect(report(s).note).toBe("刚开始");
    expect(s.trader.params).toEqual({ size: 1 });
    expect(s.front.ids("order")).toEqual([]);
    expect(s.front.said.join()).not.toContain("不该听到");
  },
);

play("how an order ended is told until it took it", async (s) => {
  const on = `{ orderEnded(state, action, ctx) {
    if (ctx.now.getTime() < state.from) throw new Error("还没准备好");
    does.orderEnded(state, action);
  }, look(state, action, ctx) { state.from = ctx.now.getTime() + 6000; } }`;
  await s.trading(doer({ on }));
  await s.press("look");
  await s.press("buy", { size: 1 });
  expect(await s.ask("rejectOrder", (await s.order("waiting")).id)).toMatchObject(DONE);
  await s.logged("还没准备好");
  // Meanwhile it goes on with the rest, and a restart forgets none of it.
  const { ticks } = report(s);
  await s.until(() => report(s).ticks > ticks);
  await s.crash();
  await s.up();
  await s.until(() => seen(s).length, 40);
  expect(seen(s)).toEqual([["1001", "open", "void"]]);
});

play("what comes at a time of day comes once, also after the engine was away", async (s) => {
  const at = new Date(s.now().getTime() + 3600_000).toISOString().slice(11, 16);
  const actions = { ...JSON.parse(doer()["manifest.json"]!).actions, daily: { at } };
  const on = `{ daily(state) { state.seen.push("daily"); } }`;
  await s.trading(doer({ on, actions }));
  await s.until(() => report(s).ticks >= 1);
  expect(seen(s)).toEqual([]);
  await s.crash();
  s.shift = 3 * 3600;
  await s.up();
  await s.until(() => seen(s).length);
  const { ticks } = report(s);
  await s.until(() => report(s).ticks > ticks + 1);
  expect(seen(s)).toEqual(["daily"]);
});

play("it keeps the history of a figure and reads it back", async (s) => {
  const on = `{ buy(state, { size }) { state.funds = size; } }`;
  const look = `(await ctx.history("funds", new Date(0))).map((p) => [p.at instanceof Date, p.value])`;
  await s.trading(doer({ on, look }));
  await s.until(() => report(s).ticks >= 2);
  await s.press("buy", { size: 2 });
  await s.press("look");
  await s.logged("got [[true,0.02],[true,2]]");
  const points = s.front.of("metric").map((m) => [m.name, m.value]);
  expect(points).toEqual([
    ["funds", 0.02],
    ["funds", 2],
  ]);
  await s.put(doer({ look: `await ctx.history("note", new Date(0))` }));
  await s.press("look");
  await s.logged("refused manifest 的 state 没有写要记 note 的历史");
});

play(
  "while the owner paused opening an open is refused, and only the owner lets it go on",
  async (s) => {
    await s.trading(doer());
    await s.press("buy", { size: 1 });
    await s.order("waiting");
    expect(await s.press("pauseOpen")).toMatchObject(DONE);
    expect((await s.order("void")).note).toBe("你暂停了开仓");
    await s.until(() => seen(s).length);
    expect(seen(s)).toEqual([["1001", "open", "void"]]);
    expect(s.trader.opens).toBe("paused");
    expect(await s.press("buy", { size: 1 })).toMatchObject({
      ok: false,
      text: "没有做成：已暂停开仓",
    });
    expect(await s.press("resumeOpen")).toMatchObject(DONE);
    expect(await s.press("buy", { size: 1 })).toMatchObject(DONE);
  },
);

play("the pages hear of a version that only looks different at once", async (s) => {
  // It does nothing by itself, so nothing else would say which version it is of.
  const still = { actions: { look: { label: "看" } } };
  await s.trading(doer(still));
  const id = await s.put(doer({ ...still, page: "<p>新页面</p>" }));
  await s.told("试单 已换上第 2 版的展示\n它没有重启");
  await s.until(() => s.trader.version === id);
});

play("a version that only looks different is put on without stopping anything", async (s) => {
  await s.trading(doer());
  await s.until(() => report(s).born);
  const { born } = report(s);
  await s.press("buy", { size: 1 });
  await s.order("waiting");
  const next = await s.submit(doer({ page: "<p>新页面</p>" }));
  await s.until(() => s.front.find("version", next)?.display === true);
  const id = await s.put(doer({ page: "<p>新页面</p>" }));
  await s.told("试单 已换上第 2 版的展示\n它没有重启");
  expect(s.trader.version).toBe(id);
  const { ticks } = report(s);
  await s.until(() => report(s).ticks > ticks);
  expect(report(s).born).toBe(born);
  const o = await s.order("waiting");
  expect(await s.sign(o)).toMatchObject(DONE);
  await s.until(() => seen(s).length);
  const code = await s.submit(doer({ page: "<p>新页面</p>", code: "// 改了" }));
  await s.until(() => s.front.find("version", code)?.display === false);
});

play("a version takes the state on, and one that cannot run is not put on", async (s) => {
  await s.trading(doer());
  await s.press("buy", { size: 1 });
  await s.ask("rejectOrder", (await s.order("waiting")).id);
  await s.until(() => seen(s).length);
  for (const [files, why] of [
    [{ ...doer(), "strategy.ts": "export const initial = {};" }, "exports no function reducer"],
    [doer({ code: `throw new Error("一开始就坏了");` }), "一开始就坏了"],
    [doer({ code: `export const migrate = () => { throw new Error("接不上"); };` }), "接不上"],
    [doer({ code: `export const migrate = () => "字";` }), "migrate gave back no object"],
  ] as const) {
    const answer = await s.approve(await s.submit(files));
    expect(answer.ok).toBe(false);
    expect(answer.text).toContain("新版本的代码跑不起来，没有换上：");
    expect(answer.text).toContain(why);
    await s.logged(why);
  }
  expect(s.trader).toMatchObject({ version: "trader@1", state: "running" });
  await s.ask("setParams", "trader", { params: { size: 3 } });
  await s.until(() => seen(s).length === 2);
  // Without a word on it the state goes on as it is, and what is new starts as it says.
  await s.put(doer({ code: `initial.fresh = "新字段";` }));
  await s.until(() => report(s).fresh);
  expect(report(s)).toMatchObject({
    fresh: "新字段",
    seen: [
      ["1001", "open", "void"],
      ["set", "size", 3],
    ],
  });
  const migrate = `export const migrate = (old) => ({ seen: [old.seen.length, old.size], ticks: 0 });`;
  await s.put(doer({ code: migrate }));
  await s.until(() => seen(s)[0] === 2);
  expect(seen(s)).toEqual([2, 3]);
  expect(s.trader.params).toEqual({ size: 3 });
});

play("one that keeps falling is started again and its order is not forgotten", async (s) => {
  await s.trading(doer());
  await s.press("buy", { size: 1 });
  await s.order("waiting");
  expect(await s.press("exit")).toMatchObject({ ok: false });
  await s.told("试单 挂了");
  await s.until(() => s.trader.state === "running");
  await s.ask("rejectOrder", (await s.order("waiting")).id);
  await s.until(() => seen(s).length);
});

play("drafts wait side by side, and approving one forgets those before it", async (s) => {
  await s.trading(doer());
  const page = (words: string) => doer({ page: `<p>${words}</p>` });
  const said = (id: string) => s.front.find("version", id);
  const first = await s.submit(page("一"));
  const second = await s.submit(page("二"));
  const third = await s.submit(page("三"));
  await s.until(() => said(third));
  // A newer one closes nothing: each of them can still be approved.
  expect([first, second, third].map((id) => said(id)?.state)).toEqual(Array(3).fill("submitted"));
  expect(said(second)?.release).toBeNull();
  // Each is a draft of the version it would be, the second, counted from one.
  const rounds = () => [first, second, third].map((id) => said(id)?.draft);
  await s.until(() => said(third)?.draft);
  expect(rounds()).toEqual([1, 2, 3].map((nth) => ({ of: 2, nth })));
  expect(await s.ask("rejectVersion", first)).toMatchObject(DONE);
  // One that was rejected keeps its number: the next would be the fourth.
  expect(rounds()).toEqual([1, 2, 3].map((nth) => ({ of: 2, nth })));

  // The one looked at is the one put on, which is not the last.
  expect(await s.approve(second)).toMatchObject(DONE);
  await s.until(() => s.trader.version === second);
  // It is the second version, though the third draft.
  await s.until(() => said(second)?.release === 2);
  // What came before it is forgotten, rejected or not; what came after waits on.
  await s.until(() => said(first)?.state === "dropped");
  expect((await s.approve(first)).text).toContain("引擎没有这个版本");
  expect(said(third)).toMatchObject({ state: "submitted", release: null });
  // A version has no number as a draft, and the count begins anew for the next one.
  expect(said(second)?.draft).toBeNull();
  await s.until(() => said(third)?.draft?.of === 3);
  expect(said(third)?.draft).toEqual({ of: 3, nth: 1 });

  expect(await s.approve(third)).toMatchObject(DONE);
  await s.until(() => said(third)?.release === 3);
  expect(said(second)).toMatchObject({ state: "retired", release: 2 });
});

play("it keeps the history of a field whatever it holds, the strategy's own choice", async (s) => {
  const state = {
    size: { label: "大小", default: 1, options: [1, 2, 3], edit: "owner" },
    funds: { label: "权益", unit: "BTC", history: true, overview: true },
    news: { label: "新闻", history: true },
  };
  const on = `{ buy(state, { size }) { state.news = size === 5 ? "x".repeat(9000) : { title: "n" + size }; } }`;
  const look = `(await ctx.history("news", new Date(0))).map((p) => p.value)`;
  await s.trading(doer({ on, look, state }));
  await s.press("buy", { size: 2 });
  await s.press("buy", { size: 3 });
  await s.press("look");
  await s.logged('got [{"title":"n2"},{"title":"n3"}]');
  // One too large is not kept, and the strategy is told so.
  await s.press("buy", { size: 5 });
  await s.logged("news 的值有 9002 字节，超过 8192 字节，没有记进历史");
  // Said once while it stays too large, not at every call: each line is written to D1.
  const ticks = report(s).ticks;
  await s.until(() => report(s).ticks >= ticks + 3);
  const told = s.front.of("log").filter((l: Json) => String(l.text).includes("没有记进历史"));
  expect(told).toHaveLength(1);
});
