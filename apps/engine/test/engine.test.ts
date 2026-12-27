// Strategies, versions, the link and what a restart recovers.
import { titleOfOrder } from "@sunshine/venues/request";
import type { ShownOrder } from "@sunshine/shared/records";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { inspect } from "node:util";
import { Config, fromEnv } from "../src/config.ts";
import { READ } from "./okx.ts";
import { older, INSTRUMENT, play, trader, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };

/** What this expression gives inside the strategy's process. */
async function said(s: Stage, code: string): Promise<string> {
  const before = s.front.log.length;
  await s.command("try", code);
  return s.until(() => s.front.log[before]);
}

if (process.getuid!() === 0)
  play("package code reaches nothing but its own", async (s) => {
    await s.trading();
    const fs = '(await load("node:fs"))';
    const net = `await new Promise((ok, no) => load("node:net").then((n) =>
      n.connect(${s.front.port}, "127.0.0.1", ok).on("error", no)))`;
    expect(await said(s, net)).toMatch(/ENETUNREACH|ECONNREFUSED/);
    expect(await said(s, `fetch("http://127.0.0.1:${s.front.port}")`)).toContain("Error");
    const db = join(s.config.data, "engine.db");
    expect(await said(s, `${fs}.readFileSync(${JSON.stringify(db)})`)).toContain("ENOENT");
    const own = join(import.meta.dirname, "../src/app.ts");
    expect(await said(s, `${fs}.readFileSync(${JSON.stringify(own)})`)).toContain("ENOENT");
    expect(await said(s, `${fs}.writeFileSync("/sandbox/strategy.ts", "")`)).toContain("EACCES");
    const mounts = `${fs}.readFileSync("/proc/self/mounts", "utf8")`;
    expect(await said(s, `/^\\S+ \\/sandbox \\S+ ro,/m.test(${mounts})`)).toBe("true");
    expect(await said(s, `${fs}.writeFileSync("/etc/passwd", "")`)).toMatch(/EACCES|EROFS/);
    expect(await said(s, "process.env")).not.toContain("engine-token");
    const others = `${fs}.readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).length`;
    expect(await said(s, others)).toBe("1");
    expect(await said(s, "process.getuid() > 20000")).toBe("true");
    expect(await said(s, "process.setuid(0)")).toMatch(/EPERM|not permitted/i);
    const decimal = 'String(new (await load("decimal.js")).default("0.1").plus("0.2"))';
    expect(await said(s, decimal)).toBe("'0.3'");
    expect(await said(s, 'load("zod")')).toMatch(/Cannot find|ENOENT|resolve/);
    const status = `${fs}.readFileSync("/proc/self/status", "utf8")`;
    expect(await said(s, `/NoNewPrivs:\\t1/.test(${status})`)).toBe("true");
    expect(await said(s, `/Cap(Eff|Prm|Bnd|Inh):\\t0*[1-9a-f]/.test(${status})`)).toBe("false");
  });
else
  // Never skipped: run again by itself as root, which confining takes.
  test("package code reaches nothing but its own", () => {
    const again = ["-t", "package code reaches nothing", "--timeout", "120000", "engine.test"];
    const run = Bun.spawnSync(["sudo", "-n", "-E", process.execPath, "test", ...again], {
      cwd: join(import.meta.dirname, ".."),
      stdio: ["ignore", "inherit", "inherit"],
    });
    expect(run.exitCode).toBe(0);
  });

if (process.getuid!() === 0)
  play(
    "a strategy that takes too much memory falls alone",
    async (s) => {
      await s.trading();
      await s.command(
        "try",
        "(() => { const all = []; for (;;) all.push(new Uint8Array(1e7).fill(1)); })()",
      );
      await s.until(() => s.front.log.some((t) => /memory|process ended/i.test(t)), 60);
      await s.until(() => s.trader.state === "running", 60);
      expect((await s.buy()).state).toBe("waiting");
    },
    { packageBytes: 512 << 20 },
  );

for (const how of ["exit", "raise"])
  play(`one strategy failing leaves the other running: ${how}`, async (s) => {
    await s.trading();
    await s.done(s.approve(await s.submit(older("vol-watch"))));
    await s.until(() => s.front.find("strategy", "vol-watch")?.report.price);
    await s.command("pause_open");
    await s.command(how);
    if (how === "exit") {
      await s.until(() => s.trader.report.starts === 2);
      await s.told("挂了");
    } else {
      await s.logged("坏了");
      const { data } = s.engine.store.the("strategy_run", "trader");
      expect(JSON.stringify(data.memory)).not.toContain("never");
    }
    // Paused before it fell, paused after.
    expect(s.trader).toMatchObject({ state: "running", opens: "paused" });
    expect(s.front.record("strategy", "vol-watch").state).toBe("running");
  });

play("an order that ended while the engine was down reaches the strategy", async (s) => {
  await s.trading();
  const o = await s.buy();
  s.okx.mode = "lost_filled";
  s.okx.lookups_fail = true;
  await s.sign(o);
  await s.order("checking");
  await s.crash();
  s.okx.lookups_fail = false;
  await s.up();
  await s.order("filled");
  await s.until(() => s.trader.report.ended?.length);
  expect(s.trader.report.ended).toEqual([[o.id, "filled"]]);
  expect(s.trader.own).toBe("holding");
});

play("versions switch, roll back and keep the state", async (s) => {
  await s.trading();
  await s.ask("set_params", "trader", { params: { size: 3 } });
  await s.until(() => s.trader.funds.now === 0.02);
  await s.command("earn", "0.0125");
  await s.sign(await s.buy());
  await s.until(() => s.trader.own === "holding");
  expect(s.front.record("version", "trader@1").result).toBe(0.0125);
  // It cannot say how to go on while holding.
  const lost = await s.submit(trader({ carries: { flat: "flat" } }));
  expect((await s.approve(lost)).text).toContain("怎么接着");
  expect(s.front.record("version", lost).blocked).toContain("持仓中");
  const params = { size: { label: "大小", default: 1, options: [1, 2] } };
  const good = await s.submit(trader({ params, code: "\n// 2\n" }));
  await s.until(() => s.front.record("version", lost).state === "closed");
  expect(s.front.record("version", good).dropped).toEqual(["大小"]);
  await s.done(s.approve(good));
  await s.until(() => s.trader.version === good && s.trader.state === "running");
  expect(s.trader).toMatchObject({ own: "holding", params: { size: 1 } });
  expect(s.front.record("version", "trader@1").state).toBe("retired");
  await s.done(s.approve("trader@1", "roll_back"));
  await s.until(() => s.trader.version === "trader@1" && s.trader.state === "running");
  expect(s.trader.own).toBe("holding");
  expect(await s.ask("ban", good)).toMatchObject(DONE);
  expect(await s.approve(good, "roll_back")).toMatchObject({ ok: false });
});

play(
  "a version approved under looser rules stops no restart and can be gone back to",
  async (s) => {
    await s.trading();
    const good = await s.submit(trader({ code: "\n// 2\n" }));
    await s.until(() => s.front.find("version", good));
    await s.done(s.approve(good));
    // Each start is counted: the first version's, this one's, and then the one after the crash.
    await s.until(() => s.trader.version === good && s.trader.report.starts === 2);
    await s.crash();
    const db = new Database(join(s.config.data, "engine.db"));
    const old = db.query("SELECT data FROM packages WHERE id = 'trader@1'").get() as {
      data: string;
    };
    const p = JSON.parse(old.data) as { files: Record<string, string> };
    const page = JSON.parse(p.files["ui.json"]!) as { elements: Record<string, object> };
    Object.assign(page.elements.f!, { visible: { $state: "/own", equals: "holding" } });
    p.files["ui.json"] = JSON.stringify(page);
    db.query("UPDATE packages SET data = ? WHERE id = 'trader@1'").run(JSON.stringify(p));
    db.close();
    await s.up();
    await s.until(() => s.trader.state === "running" && s.trader.report.starts === 3);
    await s.done(s.approve("trader@1", "roll_back"));
    await s.until(() => s.trader.version === "trader@1" && s.trader.state === "running");
    // The same page in a new version is refused.
    const again = await s.submit({ ...trader(), "ui.json": p.files["ui.json"]! });
    await s.until(() => s.front.find("version", again)?.state === "rejected");
  },
);

play("a version changed on the way is not approved", async (s) => {
  await s.up();
  const id = await s.submit(trader());
  await s.until(() => s.front.find("version", id));
  const other = { hash: "0".repeat(64), keys: s.keys };
  expect((await s.ask("approve", id, other)).text).toContain("不一样");
  // Files that do not fit their hash are not even taken.
  await s.submit(trader({ code: "// x" }));
  s.front.packages.at(-1)!.files["strategy.ts"] = "evil";
  await s.fillLibrary();
  expect(s.front.find("version", "trader@2")).toBeUndefined();
});

play("a package of the time before TypeScript is taken as history and never runs", async (s) => {
  await s.trading();
  const { "strategy.ts": _, ...files } = trader();
  const { keys: __, ...before } = JSON.parse(files["manifest.json"]!) as Json;
  files["manifest.json"] = JSON.stringify({ ...before, trades: true });
  files["strategy.py"] = "class Strategy: ...";
  const old = await s.submit(files);
  await s.until(() => s.front.find("version", old)?.state === "rejected");
  // One that was current when the engine changed under it cannot be gone back to either.
  const { store, versions } = s.engine;
  const retired = store.create("package_version", old.replace("@", "-old@"), {
    ...{ package: "trader", type: "strategy", result: null, fault: "" },
  });
  store.addPackage({ ...s.front.packages.at(-1)!, seq: 99, id: retired.id });
  expect(versions.fault(retired)).toBe("它没有 strategy.ts");
  const { hash } = s.front.packages.at(-1)!;
  expect(await versions.decide(retired.id, "ROLL_BACK", hash)).toContain("不能切换");
  store.move(retired, "APPROVED", { state_maps: true });
  store.move(retired, "OTHER_CURRENT");
  await s.crash();
  await s.up();
  await s.until(() => s.front.find("version", retired.id)?.blocked === "它没有 strategy.ts");
  expect(s.trader.version).toBe("trader@1");
});

play("taken off and put back", async (s) => {
  await s.trading();
  await s.buy();
  expect(await s.command("take_off")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "off");
  await s.order("void");
  expect((await s.command("buy")).text).toContain("没有运行");
  await s.crash();
  await s.up();
  expect(await s.command("start")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "running");
});

play("an outage leaves no gap and nothing twice", async (s) => {
  await s.trading();
  s.front.lose = 3;
  await s.command("earn", "1");
  s.front.down = true;
  for (const word of ["甲", "乙", "丙"]) s.engine.runs.write("trader", "info", word);
  await s.until(() => s.engine.backoff > 1);
  s.front.down = false;
  await s.until(() => s.front.log.slice(-3).join("") === "甲乙丙", 40);
  const moves = s.front.of("transition").map((t) => `${t.machine} ${t.id} ${t.seq}`);
  expect(new Set(moves).size).toBe(moves.length);
  await s.until(() => s.engine.store.waitingUploads() < 5);
  expect(s.front.authorized).toBe(true);
});

play("a request past its deadline or out of range does nothing", async (s) => {
  await s.trading();
  const late = s.request("set_params", "trader", { params: { size: 2 } });
  s.shift += 101;
  expect((await s.send(late, await s.passkey(late))).text).toContain("过期");
  const set = async (params: Json): Promise<string> =>
    (await s.ask("set_params", "trader", { params })).text as string;
  expect(await set({ size: 9 })).toContain("范围");
  expect(await set({ no: 1 })).toContain("没有参数");
  // What every object has is no parameter and no command.
  expect(await set({ constructor: 1 })).toContain("没有参数");
  expect((await s.command("drain", 1)).text).toContain("没有这个指令");
  expect((await s.command("toString", 1)).text).toContain("没有这个指令");
  expect((await s.ask("sell_everything", "trader")).text).toBe("引擎不认识这个请求");
  expect(s.trader.params).toEqual({ size: 1 });
});

play("parameters signed together change together or not at all", async (s) => {
  await s.open();
  const params = {
    first: { label: "甲", default: 1, options: [1, 2] },
    second: { label: "乙", default: 1, options: [1, 2] },
  };
  await s.done(s.approve(await s.submit(trader({ params }))));
  await s.until(() => s.trader.state === "running");
  await s.buy();
  const bad = await s.ask("set_params", "trader", { params: { first: 2, second: 9 } });
  expect(bad.text).toContain("乙");
  expect(s.trader.params).toEqual({ first: 1, second: 1 });
  await s.order("waiting");
  const both = { params: { first: 2, second: 2 } };
  expect(await s.ask("set_params", "trader", both)).toMatchObject(DONE);
  expect(s.trader.params).toEqual({ first: 2, second: 2 });
  expect((await s.order("void")).note).toBe("你改了参数“甲”、“乙”");
});

play("a metric no page shows is refused", async (s) => {
  await s.trading();
  await s.until(() => s.trader.funds.now !== null);
  expect(s.trader.funds).toEqual({ metric: "funds", coin: "BTC", now: 0.02 });
  await s.command("try", 'ctx.metric("other", 1)');
  await s.logged("no metric other");
});

play("the example strategy buys and sells with two signatures", async (s) => {
  await s.open();
  const fast = older("call-buyer");
  fast["manifest.json"] = JSON.stringify({ ...JSON.parse(fast["manifest.json"]!), every: 1 });
  await s.done(s.approve(await s.submit(fast)));
  let o = await s.order("waiting");
  expect(titleOfOrder(o.shown as ShownOrder)).toContain("买入 BTC 看涨期权，行权价 100,000");
  expect(await s.sign(o)).toMatchObject(DONE);
  const run = (): Json => s.front.record("strategy", "call-buyer");
  await s.until(() => run().own === "holding");
  s.shift += 2 * 3600;
  s.okx.spot = 108_000;
  o = await s.order("waiting");
  expect(o.why).toContain("止盈");
  expect(o.shown.position).toEndWith("→ 0");
  expect(await s.sign(o)).toMatchObject(DONE);
  await s.until(() => run().own === "watching");
  // What it has is what was put in and what it made, in BTC.
  await s.until(() => run().funds.now > 0.02);
  expect(run().funds.coin).toBe("BTC");
  expect(s.front.of("log").filter((x) => x.level === "error")).toEqual([]);
});

test("live trading takes no shortcuts", () => {
  const given = { data: "/d", url: "x", token: "", owner: [], rpId: "", origin: "" };
  expect(() => new Config({ ...given, demo: false, unconfined: true })).toThrow("unconfined");
  const venueUrls = { okx: "http://x" };
  expect(() => new Config({ ...given, demo: false, venueUrls })).toThrow("stand-in");
  const env = {
    ...{ DATA_DIR: "/d", CONSOLE_URL: "https://c", ENGINE_TOKEN: "s3cret" },
    ...{ RP_ID: "c", CONSOLE_ORIGIN: "https://c" },
  };
  const config = fromEnv(env);
  expect(config).toMatchObject({ demo: true, trading: false, unconfined: false });
  expect(inspect(config) + JSON.stringify(config)).not.toContain("s3cret");
  // A word that is neither is no answer to whether money is at stake.
  expect(() => fromEnv({ ...env, DRY_RUN: "yes" })).toThrow("DRY_RUN");
});

play("an agent drives its strategy and only the owner signs", async (s) => {
  await s.trading();
  await s.done(s.approve(await s.submit(older("idea-desk"))));
  const run = (): Json | undefined => s.front.find("strategy", "idea-desk");
  await s.until(() => run()?.state === "running");
  const tell = (message: Json, target = "idea-desk"): Promise<Json> =>
    s.send(s.request("tell", target, { message, from: "claude" }), null);
  const instrument = INSTRUMENT;

  expect((await tell({ do: "buy" }, "trader")).text).toContain("only a strategy of kind agent");
  expect(await tell({ do: "buy", why: "太贵的", instrument, size: "9" })).toMatchObject(DONE);
  await s.until(() => JSON.stringify(run()!.report.ideas ?? "").includes("超过你设的"));
  expect(await tell({ do: "buy", why: "波动率偏低", instrument, size: "1" })).toMatchObject(DONE);
  const o = await s.order("waiting");
  expect(o).toMatchObject({ strategy: "idea-desk", why: "claude：波动率偏低" });
  expect(s.okx.sent).toEqual([]);
  expect(await s.sign(o)).toMatchObject(DONE);
  await s.until(() => run()!.report.position.length);
  expect(await tell({ do: "sell", why: "赚够了", instrument, size: "1" })).toMatchObject(DONE);
  expect(await s.sign(await s.order("waiting"))).toMatchObject(DONE);
  await s.until(() => !run()!.report.position.length && run()!.own === "listening");
  await s.told("Agent 期权分析师 第 1 版 待审核");
});

play("a package with a syntax error cannot be approved and says where", async (s) => {
  await s.up();
  const files = older("vol-watch");
  files["strategy.ts"] = "const a = 1;\n\nfunction (\n";
  const bad = await s.submit(files);
  await s.until(() =>
    s.front.find("version", bad)?.blocked.includes("strategy.ts 第 3 行有语法错误"),
  );
  expect((await s.approve(bad)).text).toContain("语法错误");
  expect(s.front.record("version", bad).state).toBe("submitted");
});

play("a strategy that fails every time is said once", async (s) => {
  await s.trading();
  for (let i = 0; i < 4; i++) await s.command("raise");
  await s.until(() => s.front.log.filter((t) => t.includes("坏了")).length >= 4);
  await s.told("代码出错了");
  expect(s.front.said.filter((t) => t.includes("代码出错了"))).toHaveLength(1);
});

play("a fault of the engine's own restarts the strategy and is said", async (s) => {
  await s.trading();
  const { runs } = s.engine;
  const real = runs.store.bind(runs);
  runs.store = () => {
    runs.store = real;
    throw new Error("内部错误");
  };
  await s.told("挂了");
  await s.until(() => s.trader.report.starts === 2);
  await s.logged("内部错误");
  expect(s.trader.state).toBe("running");
  expect((await s.buy()).state).toBe("waiting");
});

play("a key the venue dropped is noticed when a strategy trips over it", async (s) => {
  await s.trading();
  s.okx.gone.push(READ.key!);
  await s.command("buy");
  await s.until(() => s.front.record("key", s.keys.read!).state === "dead");
  await s.told("只读密钥“read” 不能用了");
});

play("a command says what came of it", async (s) => {
  await s.trading();
  expect(await s.command("buy")).toMatchObject({ ok: true, text: "已提出 #1001，还要你签名" });
  const again = await s.command("buy");
  expect(again.ok).toBe(false);
  expect(again.text).toContain("上一张单还没有结束");
  expect((await s.command("raise")).text).toContain("代码出错了");
  expect((await s.command("exit")).text).toContain("挂了");
  await s.until(() => s.trader.state === "running");
  // Nothing to say when it did what was asked and proposed nothing.
  expect(await s.command("earn", "1")).toMatchObject({ ok: true, text: "" });
});

play("a command cut off by a restart is not run twice", async (s) => {
  await s.trading();
  const reached = Promise.withResolvers<void>();
  // The strategy does it, and the engine dies before it answers.
  s.engine.runs.cameOf = () => {
    reached.resolve();
    return new Promise(() => {});
  };
  const asked = s.command("buy");
  await reached.promise;
  await s.order("waiting");
  await s.crash();
  await s.up();
  expect((await asked).text).toBe("已提出 #1001，还要你签名");
  await s.ask("reject_order", "1001");
  await Bun.sleep(1000);
  expect(s.front.ids("order")).toEqual(["1001"]);
});

play("a package for an exchange, as they were before, can no longer be used", async (s) => {
  await s.up();
  const manifest = { type: "venue", id: "okx", name: "OKX" };
  const old = { "venue.ts": "export {};", "manifest.json": JSON.stringify(manifest) };
  const id = await s.submit(old);
  await s.until(() => s.front.find("version", id)?.state === "rejected");
  expect(s.front.record("version", id).blocked).toBe("它没有 strategy.ts");
  expect((await s.approve(id)).ok).toBe(false);
});

play("a strategy says what became of it, and the details beneath", async (s) => {
  await s.trading();
  const long = "今天没有开仓：".padEnd(60, "很");
  for (const words of [`"接管了现有仓位", "卖出 50 张"`, `"停止开新仓"`, `"${long}"`])
    await s.command("try", `ctx.notify(${words})`);
  await s.told("今天没有开仓");
  const said = s.front.of("notice").filter((n) => n.message.tone === "says");
  const from = "策略说的，平台没有核对";
  expect(said.map((n) => n.message)).toMatchObject([
    { of: "试单", what: "接管了现有仓位", quote: { from, text: "卖出 50 张" } },
    { of: "试单", what: "停止开新仓", quote: { from, text: "" } },
    // All in one text, as strategies written before do it.
    { of: "试单", what: "有消息", quote: { from, text: long } },
  ]);
});

play("a message carries no address but ours", async (s) => {
  await s.up();
  const { notices } = s.engine;
  for (const bad of ["https://evil.test/#1", "evil.example/sign", "HTTP://EVIL.TEST"])
    notices.say("alert", {
      ...{ tone: "says", what: `去签名 ${bad}`, of: bad, lines: [bad] },
      ...{ quote: { from: bad, text: `去签名 ${bad}` }, open: null },
    });
  const words = "波动率 53.0%，价格 $100,000.50，v1.2。";
  notices.say("alert", {
    ...{ tone: "says", what: "策略消息", of: "", lines: [words], quote: null },
    open: { label: "看订单", path: "/orders/1" },
  });
  await s.until(() => s.front.said.length === 4);
  expect(JSON.stringify(s.front.of("notice"))).not.toMatch(/evil/i);
  expect(s.front.of("notice").at(-1)!.message.lines).toEqual([words]);
});

play("a strategy that only fails is shown so until a good version comes", async (s) => {
  await s.trading();
  await s.until(() => s.trader.health === "well" && s.trader.updated_at);
  const code = '\nStrategy.prototype.tick = () => { throw new Error("x"); };\n';
  await s.done(s.approve(await s.submit(trader({ code }))));
  await s.until(() => s.trader.health === "failing");
  expect(s.trader.state).toBe("running");
  const worked = s.trader.updated_at;
  await Bun.sleep(1500);
  expect(s.trader.updated_at).toBe(worked);
  await s.done(s.approve(await s.submit(trader({ code: "\n// good\n" }))));
  await s.until(() => s.trader.health === "well" && s.trader.updated_at > worked);
});
