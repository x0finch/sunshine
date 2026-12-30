// What an engine finds in its storage of a time with other rules: strategies it cannot run any more.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { doer, folder, play, trader, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const OLD = {
  ...{ type: "strategy", id: "trader", name: "试单", kind: "code", keys: ["trade"] },
  ...{ service: "okx", every: 60, params: {}, commands: {}, states: {}, carries: {} },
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
  change("things", "machine = 'strategyRun' AND id = 'trader'", (d) =>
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
  const look = `(await ctx.history("funds", new Date(0))).map((p) => p.value)`;
  await s.put(doer({ look }));
  await s.until(() => s.trader.report.ticks >= 1);
  expect(s.trader.report).not.toHaveProperty("a");
  expect(s.trader).toMatchObject({ params: { size: 1 }, report: { seen: [] } });
  await s.press("look");
  await s.logged("got [0.02]");
  await s.until(() => s.front.record("version", "trader@1").state === "retired");
  expect(s.front.record("version", "trader@1").blocked).toBe("引擎不支持它的 manifest.json 写法");
  const back = await s.approve("trader@1", "rollBack");
  expect(back.text).toBe("引擎不支持它的 manifest.json 写法，不能切换");
});

play("nobody follows an order it had on the way: the owner is told to look himself", async (s) => {
  await s.trading();
  Object.assign(s.okx, { mode: "lostFilled", lookupsFail: true });
  await s.sign(await s.buy());
  await s.order("checking");
  // Taken off, it still waited for that order.
  expect(await s.command("takeOff")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "finishing");
  await s.crash();
  age(s);
  await s.up();
  await s.until(() => s.trader.state === "off");
  const next = await s.submit(trader());
  expect((await s.approve(next)).text).toBe(
    "旧版本还有一张订单没有结果，引擎查不了它。请用另一个 id 提交新策略",
  );
  s.shift += 125;
  await s.told("试单 开仓单一直没有结果");
  await s.told("请去交易所看一下。引擎不会重发");
});

play(
  "a key and an order stored under names the engine no longer has are not left as if they worked",
  async (s) => {
    await s.trading();
    await s.buy();
    await s.crash();
    const db = new Database(join(s.config.data, "engine.db"));
    const rows = db
      .query("SELECT machine, id, data FROM things WHERE machine IN ('exchangeKey', 'order')")
      .all() as { machine: string; id: string; data: string }[];
    for (const { machine, id, data } of rows) {
      const of = JSON.parse(data) as Json;
      const named = machine === "order" ? of.shown : of;
      named.service = named.capability;
      delete named.capability;
      db.query("UPDATE things SET data = ? WHERE machine = ? AND id = ?").run(
        JSON.stringify(of),
        machine,
        id,
      );
    }
    db.close();
    await s.up();
    expect((await s.order("void")).note).toBe("引擎读不懂这张单存下的样子");
    const keys = s.front.ids("key");
    await s.until(() => keys.every((id) => s.front.record("key", id).state === "dead"));
    await s.told("引擎读不懂它存下的样子，请移除后重新添加");
    // The rest goes on, and the stop still works.
    expect(await s.ask("stop", "engine")).toMatchObject(DONE);
  },
);

/** Has the storage be as an engine left it that wrote names with an underscore. */
function underscore(s: Stage): void {
  const snake = (name: string): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  const old = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(old);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [snake(key), old(v)]));
  };
  const db = new Database(join(s.config.data, "engine.db"));
  db.run("ALTER TABLE history RENAME COLUMN fromState TO from_state");
  db.run("ALTER TABLE history RENAME COLUMN toState TO to_state");
  // And with the names things had then: a key said its role and its venue, an order its venue, and a
  // strategy named a key it had not with null.
  const then = (machine: string, data: Json): Json => {
    if (machine === "exchangeKey") {
      const { secret, capability, ...rest } = data;
      return { ...rest, role: secret, venue: capability, main: false };
    }
    if (machine === "order") {
      const { capability, ...shown } = data.shown;
      return { ...data, shown: { ...shown, venue: capability } };
    }
    if (machine === "strategyRun") return { ...data, keys: { trade: null, ...data.keys } };
    return data;
  };
  const things = db.query("SELECT machine, id, data FROM things").all() as Json[];
  for (const { machine, id, data } of things)
    db.query("UPDATE things SET machine = ?, data = ? WHERE machine = ? AND id = ?").run(
      snake(machine),
      JSON.stringify(old(then(machine, JSON.parse(data)))),
      machine,
      id,
    );
  for (const { machine } of db.query("SELECT DISTINCT machine FROM history").all() as Json[])
    db.query("UPDATE history SET machine = ? WHERE machine = ?").run(snake(machine), machine);
  db.close();
}

play("what an engine stored with underscores in its names is read as it is now", async (s) => {
  await s.trading();
  await s.buy();
  expect(await s.ask("stop", "engine")).toMatchObject(DONE);
  await s.crash();
  underscore(s);
  await s.up();
  // The stop holds, the order is there to be signed once it is lifted, and the strategy runs.
  await s.until(() => s.front.record("engine", "").stop === "stopped");
  await s.until(() => s.trader.state === "running");
  const waiting = await s.order("waiting");
  // No key has to be typed again: both are as they were, and the one the engine keeps still opens.
  const keys = s.front.ids("key").map((id) => s.front.record("key", id));
  const said = keys.map((k) => `${k.state} ${k.capability} ${k.secret}`);
  expect(said.toSorted()).toEqual(["usable okx read", "usable okx trade"]);
  expect(await s.ask("lift", "engine")).toMatchObject(DONE);
  await s.sign(waiting);
  await s.order("filled");
  const db = new Database(join(s.config.data, "engine.db"));
  const machines = db.query("SELECT DISTINCT machine FROM things ORDER BY machine").all() as Json[];
  expect(machines.map((m) => m.machine).filter((m: string) => m.includes("_"))).toEqual([]);
  db.close();
});

play(
  "a version the frontend hands over broken is passed over, and holds nothing else up",
  async (s) => {
    await s.trading();
    const broken = { seq: s.front.packages.length + 1, id: "broken@1" };
    s.front.packages.push(broken as never);
    // The stop is a request like any other, and comes with the same answer of the frontend.
    expect(await s.ask("stop", "engine")).toMatchObject(DONE);
    // Those after it come.
    expect(await s.ask("lift", "engine")).toMatchObject(DONE);
    await s.put(doer());
    expect(s.trader.state).toBe("running");
  },
);
