// What an engine finds in its storage of a time with other rules: strategies it cannot run any more.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { doer, folder, play, trader, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const OLD = {
  ...{ type: "strategy", id: "trader", name: "试单", kind: "code", keys: ["trade"] },
  ...{ capability: "okx", every: 60, params: {}, commands: {}, states: {}, carries: {} },
};

/** Has the storage hold the trader as an engine of that time left it: with a manifest of its own form. */
function age(s: Stage): void {
  const db = new Database(join(s.config.data, "engine.db"));
  const change = (table: string, where: string, edit: (data: Json) => void): void => {
    const row = db.query(`SELECT data FROM ${table} WHERE ${where}`).get() as { data: string };
    const data = JSON.parse(row.data) as Json;
    edit(data);
    db.query(`UPDATE ${table} SET data = ? WHERE ${where}`).run(JSON.stringify(data));
  };
  change("packages", "id = 'trader@1'", ({ files }) => {
    files["manifest.json"] = JSON.stringify(OLD);
    files["ui.json"] = "{}";
    delete files["page.html"];
  });
  change("things", "machine = 'strategy_run' AND id = 'trader'", (d) =>
    Object.assign(d, {
      manifest: OLD,
      ...{ own: "holding", own_label: "持仓中", report: { a: 1 }, memory: { a: 1 }, metrics: [] },
      todo: [["order", [{ id: "1" }], 0]],
    }),
  );
  db.close();
}

play("a strategy the engine can no longer run is taken off, and the owner is told", async (s) => {
  await s.trading();
  await s.done(s.approve(await s.submit(folder("vol-watch"))));
  await s.until(() => s.front.find("strategy", "vol-watch")?.state === "running");
  await s.buy();
  await s.crash();
  age(s);
  await s.up();
  await s.until(() => s.trader.state === "off");
  expect((await s.order("void")).note).toBe("策略下线了");
  await s.told(
    "试单 下线了，引擎不再支持它的写法\n它的持仓现在没有策略盯着\n要继续，请换上新写法的版本",
  );
  expect(s.trader).toMatchObject({ name: "试单", report: {}, params: {}, funds: null });
  // It keeps nothing else from working.
  await s.until(() => s.front.record("strategy", "vol-watch").state === "running");
  expect(await s.ask("stop", "engine")).toMatchObject(DONE);
  expect(await s.command("start")).toMatchObject({
    ok: false,
    text: "引擎不支持它的 manifest.json 写法",
  });
  // Told once, not at every start.
  await s.crash();
  await s.up();
  await s.until(() => s.front.said.length);
  expect(s.front.said.filter((t) => t.includes("不再支持它的写法"))).toHaveLength(1);
  expect(s.trader.state).toBe("off");
});

play("a new version takes its place, starts from nothing, and there is no way back", async (s) => {
  await s.trading();
  await s.press("earn", { made: 0.5 });
  await s.until(() => s.trader.funds.now === 0.52);
  await s.crash();
  age(s);
  await s.up();
  await s.until(() => s.trader.state === "off");
  const look = `ctx.history("funds", new Date(0)).map((p) => p.value)`;
  await s.put(doer({ look }));
  await s.until(() => s.trader.report.ticks >= 1);
  expect(s.trader.report).not.toHaveProperty("a");
  expect(s.trader).toMatchObject({ params: { size: 1 }, report: { seen: [] } });
  await s.press("look");
  await s.logged("got [0.02]");
  await s.until(() => s.front.record("version", "trader@1").state === "retired");
  expect(s.front.record("version", "trader@1").blocked).toBe("引擎不支持它的 manifest.json 写法");
  const back = await s.approve("trader@1", "roll_back");
  expect(back.text).toBe("引擎不支持它的 manifest.json 写法，不能切换");
});

play("an order it had on the way is looked up, and nothing takes its place before", async (s) => {
  await s.trading();
  Object.assign(s.okx, { mode: "lost_filled", lookups_fail: true });
  await s.sign(await s.buy());
  await s.order("checking");
  await s.crash();
  age(s);
  await s.up();
  await s.until(() => s.trader.state === "off");
  const next = await s.submit(trader());
  expect((await s.approve(next)).text).toBe("旧版本还有订单没有结束，等它结束再换");
  s.okx.lookups_fail = false;
  await s.order("filled", 30);
  await s.done(s.approve(next));
  await s.until(() => s.trader.version === next && s.trader.state === "running");
  await s.until(() => s.trader.report.starts === 1);
  // It never proposed that order and hears nothing of it.
  expect(s.trader.report.ended).toEqual([]);
});
