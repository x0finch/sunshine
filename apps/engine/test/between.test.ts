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

play("how an order ended while it was off is told once it is on again", async (s) => {
  await s.trading(doer());
  await s.press("buy", { size: 1 });
  const order = await s.order("waiting");
  Object.assign(s.okx, { mode: "lost_filled", unknown: "50001", broken: true });
  await s.sign(order);
  await s.order("checking");
  expect(await s.command("take_off")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "off");
  Object.assign(s.okx, { broken: false, unknown: "" });
  await s.order("filled", 30);
  expect(seen(s)).toEqual([]);
  expect(await s.command("start")).toMatchObject(DONE);
  await s.until(() => seen(s).length);
  expect(seen(s)).toEqual([["1001", "open", "filled"]]);
});

play("a package it cannot read keeps nothing from the owner", async (s) => {
  await s.open();
  const files = doer();
  files["manifest.json"] = JSON.stringify({ ...JSON.parse(files["manifest.json"]!), extra: 1 });
  const id = await s.submit(files);
  await s.until(() => s.front.find("version", id)?.state === "rejected");
  expect(s.front.find("version", id)).toMatchObject({ blocked: "引擎读不懂它的 manifest.json" });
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

play("one of the older form that is off says how it can be replaced", async (s) => {
  await s.trading(trader());
  await s.buy();
  expect(await s.command("take_off")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "off");
  const next = await s.submit(doer());
  const said = await s.approve(next);
  expect(said.text).toBe("还有订单没有结束，或者结果还没处理完，先启动它，等它结束再换");
  expect(await s.command("start")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "running");
  for (let n = 0; n < 10 && s.trader.version !== next; n++) {
    await s.approve(next);
    await Bun.sleep(500);
  }
  expect(s.trader.version).toBe(next);
});
