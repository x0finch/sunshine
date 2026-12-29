// What happens to a strategy while something else is under way: off, at work, or being replaced.
import { expect } from "bun:test";
import { READ, typed } from "./okx.ts";
import { doer, play, trader, type Stage } from "./stage.ts";

const DONE = { ok: true };
const seen = (s: Stage): unknown[] => (s.trader.report as { seen: unknown[] }).seen;
/** Another read-only key of the same account. */
async function second(s: Stage): Promise<string> {
  const key = typed("read-2", "secret-2", "pass-2");
  s.okx.add(key, { ...s.okx.keys[READ.key!]!, label: "" });
  const [id, answer] = await s.addKey("read", key, "第二把");
  expect(answer).toMatchObject(DONE);
  return id;
}
/** Loads for three seconds. */
const SLOW = "await new Promise((done) => setTimeout(done, 3000));";

play("one that is taken off stays until it heard how its order ended", async (s) => {
  await s.trading(doer());
  await s.press("buy", { size: 1 });
  const order = await s.order("waiting");
  Object.assign(s.okx, { mode: "lost_filled", lookups_fail: true });
  await s.sign(order);
  await s.order("checking");
  expect(await s.command("take_off")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "finishing");
  // It does nothing else meanwhile.
  expect(await s.command("take_off")).toMatchObject({ ok: false, text: "它正在下线" });
  expect(await s.command("start")).toMatchObject({
    ok: false,
    text: "它正在下线，等它停下再启动",
  });
  expect((await s.press("buy", { size: 1 })).text).toContain("没有运行");
  s.okx.lookups_fail = false;
  await s.order("filled", 30);
  await s.until(() => s.trader.state === "off");
  expect(seen(s)).toEqual([["1001", "open", "filled"]]);
  expect(await s.command("start")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "running");
  expect(seen(s)).toEqual([["1001", "open", "filled"]]);
});

play("one that is taken off is asked for no new signature", async (s) => {
  await s.trading();
  s.okx.mode = "lost_absent";
  await s.sign(await s.buy());
  await s.order("checking");
  expect(await s.command("take_off")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "finishing");
  s.shift += 36;
  expect((await s.order("void")).note).toBe("策略下线了");
  await s.until(() => s.trader.state === "off");
  expect(s.okx.sent).toHaveLength(1);
});

play("one that is taken off proposes nothing more", async (s) => {
  const code = `
const before = does.order_ended;
does.order_ended = async (state, action, ctx) => {
  before(state, action, ctx);
  try {
    await does.buy(state, { type: "buy", size: 1 }, ctx);
  } catch (e) {
    state.why = e.message;
  }
};
`;
  await s.trading(trader({ code }));
  s.okx.lookups_fail = true;
  await s.sign(await s.buy());
  await s.order("sent");
  expect(await s.command("take_off")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "finishing");
  s.okx.lookups_fail = false;
  await s.until(() => s.trader.state === "off");
  expect(s.trader.report.why).toContain("策略正在下线，不能再提单");
});

play("a package it cannot read keeps nothing from the owner", async (s) => {
  await s.open();
  const files = doer();
  files["manifest.json"] = JSON.stringify({ ...JSON.parse(files["manifest.json"]!), extra: 1 });
  const id = await s.submit(files);
  await s.until(() => s.front.find("version", id)?.state === "rejected");
  expect(s.front.find("version", id)).toMatchObject({
    blocked: "引擎不支持它的 manifest.json 写法",
  });
  expect(await s.ask("stop", "engine")).toMatchObject(DONE);
});

play("a parameter changed while it works costs nothing of that work", async (s) => {
  const on = `{ look(state) { Bun.sleepSync(3000); state.note = "做完了"; } }`;
  await s.trading(doer({ on }));
  const pressed = s.press("look");
  await Bun.sleep(1000);
  expect(await s.ask("set_params", "trader", { params: { size: 3 } })).toMatchObject(DONE);
  expect(await pressed).toMatchObject(DONE);
  await s.until(() => (s.trader.report as { note: string }).note === "做完了");
  await s.until(() => seen(s).length);
  expect(seen(s)).toEqual([["set", "size", 3]]);
  expect(s.trader).toMatchObject({ health: "well", params: { size: 3 } });
});

play("keys changed while a version is tried out stay changed", async (s) => {
  await s.trading(doer({ code: SLOW }));
  await s.put(doer({ code: "// 2" }));
  const read = await second(s);
  const back = s.approve("trader@1", "roll_back");
  await Bun.sleep(1000);
  const keys = { trade: s.keys.trade, read };
  expect(await s.ask("set_keys", "trader", { keys })).toMatchObject(DONE);
  expect(await back).toMatchObject(DONE);
  await s.until(() => s.trader.version === "trader@1");
  expect(s.trader.keys).toMatchObject({ read });
});

play("another page approved on another key is put on with that key", async (s) => {
  await s.trading(doer());
  const next = await s.submit(doer({ page: "<p>新</p>" }));
  await s.until(() => s.front.find("version", next)?.display === true);
  const keys = { trade: s.keys.trade, read: await second(s) };
  const { hash } = s.front.packages.find((p) => p.id === next)!;
  expect(await s.ask("approve", next, { hash, keys })).toMatchObject(DONE);
  await s.until(() => s.trader.version === next && s.trader.state === "running");
  expect(s.trader.keys).toMatchObject(keys);
});

play("one that is never idle for long can be replaced by one that loads for long", async (s) => {
  await s.trading(doer());
  expect(await s.approve(await s.submit(doer({ code: SLOW })))).toMatchObject(DONE);
  await s.until(() => s.trader.version === "trader@2");
});
