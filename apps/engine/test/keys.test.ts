// The key library: what may enter it, who may use it, and that the trade key is never here.
import { expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SIGNERS } from "@sunshine/capabilities/sign";
import { ACCOUNT, READ, TRADE, typed } from "./okx.ts";
import { INSTRUMENT, play, trader, type Stage } from "./stage.ts";

const OTHER = typed("read-2", "secret-2", "pass-2");
const off = async (s: Stage): Promise<void> => {
  await s.command("takeOff");
  await s.until(() => s.trader.state === "off");
};

for (const [role, okx, why] of [
  ["trade", { perm: "read_only,trade,withdraw" }, "可以提币"],
  ["trade", { perm: "read_only" }, "没有交易权限"],
  ["read", { perm: "read_only,trade" }, "有别的权限"],
  ["read", { perm: "read_only,something_new" }, "有别的权限"],
] as const)
  play(`a key that may do too much or too little stays out: ${role} ${why}`, async (s) => {
    await s.up();
    Object.assign(s.okx.keys[(role === "trade" ? TRADE : READ).key!]!, okx);
    const [id, answer] = await s.addKey(role);
    expect(answer.text).toContain(why);
    expect(s.front.record("key", id).state).toBe("refused");
  });

/** An engine with keys whose trade key is bound to no IP. */
async function unbound(s: Stage, begin: () => Promise<void>): Promise<string> {
  s.okx.keys[TRADE.key!]!.ip = "";
  await begin();
  return s.keys.trade!;
}
const use = (s: Stage, id: string): string => s.front.record("key", id).use;
const DAY = 86_400;
const reminded = (s: Stage): string[] => s.front.said.filter((t) => t.includes("天没用了"));

play("a trade key without an IP is told of before the exchange stops it, once", async (s) => {
  const id = await unbound(s, () => s.open());
  expect(use(s, id)).toBe("recent");
  expect(s.front.record("key", s.keys.read!).use).toBeNull();
  s.shift = 9.9 * DAY;
  s.engine.keys.remind();
  s.shift = 10.1 * DAY;
  s.engine.keys.remind();
  await s.told("交易密钥“trade” 快被停用\n已经 10 天没用了，满 14 天交易所会停用它");
  expect(use(s, id)).toBe("idle");
  s.shift = 11 * DAY;
  await s.crash();
  await s.up();
  s.engine.keys.remind();
  await Bun.sleep(500);
  expect(reminded(s)).toHaveLength(1);
  expect(reminded(s)[0]).toContain(`/keys?use=${id}`);
  // One question the phone signs with it, and the days are counted anew.
  expect(await s.useKey(id)).toMatchObject({ ok: true });
  await s.until(() => use(s, id) === "recent");
  s.shift = 20 * DAY;
  s.engine.keys.remind();
  await Bun.sleep(500);
  expect(reminded(s)).toHaveLength(1);
  expect(s.okx.sent).toEqual([]);
});

play("an order counts as a use, and a key bound to an IP needs none", async (s) => {
  const id = await unbound(s, () => s.trading());
  s.shift = 9 * DAY;
  expect(await s.sign(await s.buy())).toMatchObject({ ok: true });
  await s.order("filled");
  s.shift = 18 * DAY;
  s.engine.keys.remind();
  await Bun.sleep(500);
  expect([use(s, id), ...reminded(s)]).toEqual(["recent"]);
});

play("a key bound to an IP is never told of", async (s) => {
  await s.open();
  s.shift = 30 * DAY;
  s.engine.keys.remind();
  await Bun.sleep(500);
  expect(reminded(s)).toEqual([]);
  expect(use(s, s.keys.trade!)).toBeNull();
});

play("only this trade key renews itself, and one the exchange stopped is dead", async (s) => {
  const id = await unbound(s, () => s.open());
  expect((await s.useKey(id, READ)).text).toBe("签名用的不是这把密钥");
  expect((await s.useKey(s.keys.read!)).text).toBe("这把交易密钥不能用了");
  s.okx.accountCode = "50001";
  expect((await s.useKey(id)).text).toContain("没有回应");
  expect(s.front.record("key", id).state).toBe("usable");
  s.okx.accountCode = "0";
  s.okx.gone.push(TRADE.key!);
  expect((await s.useKey(id)).text).toContain("找不到这把密钥");
  await s.until(() => s.front.record("key", id).state === "dead");
  await s.told("交易密钥“trade” 不能用了");
});

play("a key the exchange does not know or already here stays out", async (s) => {
  await s.up();
  const wrong = { ...READ, secret: "another-secret" };
  expect((await s.addKey("read", wrong))[1].text).toContain("Secret");
  expect((await s.addKey("read", READ, "第一把"))[1]).toMatchObject({ ok: true });
  expect((await s.addKey("read"))[1].text).toContain("这把已经加过了，叫“第一把”");
});

for (const [what, key, why] of [
  ["Passphrase", { ...READ, passphrase: "another-pass" }, "Passphrase 不对"],
  ["API key", typed("read-0", "secret-0", "pass-0"), "找不到这把密钥"],
] as const)
  play(
    `a key typed with a wrong ${what} stays out, and the owner reads which it was`,
    async (s) => {
      await s.up();
      const [id, answer] = await s.addKey("read", key);
      expect(answer.ok).toBe(false);
      expect(answer.text).toContain(why);
      expect(s.front.record("key", id).state).toBe("refused");
    },
  );

play("the engine never holds the trade key nor the read key in the open", async (s) => {
  await s.trading();
  expect(await s.sign(await s.buy())).toMatchObject({ ok: true });
  await s.order("filled");
  const { data } = s.config;
  // What it keeps is kept at the frontend; what it writes on its own disk is looked at too.
  const stored = Buffer.concat([
    ...readdirSync(data, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => readFileSync(join(f.parentPath, f.name))),
    Buffer.from(JSON.stringify([...s.front.kept.values()])),
  ]);
  expect(stored.includes("trader")).toBe(true);
  const told = JSON.stringify([...s.front.uploads.values()]);
  for (const { secret, passphrase } of [TRADE, READ])
    for (const word of [secret!, passphrase!]) {
      expect(stored.includes(word)).toBe(false);
      expect(told).not.toContain(word);
    }
});

play("a strategy that trades needs both keys of one account", async (s) => {
  await s.up();
  const version = await s.submit(trader());
  expect((await s.approve(version)).text).toBe("要选一把交易密钥");
  [s.keys.trade] = await s.addKey("trade");
  // It only declared to trade; the platform looks its orders up with the other.
  expect((await s.approve(version)).text).toBe("要选一把只读密钥");
  s.okx.keys[READ.key!]!.uid = "200";
  [s.keys.read] = await s.addKey("read");
  expect((await s.approve(version)).text).toContain("同一个账户");
  // Neither role stands in for the other.
  s.keys.read = s.keys.trade;
  expect((await s.approve(version)).text).toContain("不能用");
});

play("a strategy gets the keys it declared and no others", async (s) => {
  await s.open();
  const reads = await s.submit(trader({ access: ["readMarket", "readAccount"] }));
  const { hash } = s.front.packages.at(-1)!;
  expect((await s.ask("approve", reads, { hash, keys: s.keys })).text).toBe(
    "这个策略不需要交易密钥",
  );
  await s.done(s.approve(reads));
  // Told only once it runs: approving it starts its process and does not wait for it.
  await s.until(() => s.trader?.version === reads && s.trader.state === "running");
  await s.run('(await ctx.okx.readAccount({ path: "/api/v5/account/config" }))[0].uid');
  await s.logged(`'${ACCOUNT}'`);
  await s.press("buy", { size: 1 });
  await s.logged("proposeOrder is not a function");
  // Nor does it help to ask the engine behind the back of `ctx`.
  const order = { instrument: INSTRUMENT, side: "buy", size: "1", price: "0.05" };
  const forged = JSON.stringify({
    ask: "use",
    args: [["okx", "proposeOrder"], { kind: "open", order, why: "测试" }],
  });
  await s.run(`load("node:fs").then((fs) => {
    fs.writeSync(4, ${JSON.stringify(`${forged}\n`)});
    const answer = Buffer.alloc(1000);
    return answer.toString("utf8", 0, fs.readSync(3, answer));
  })`);
  await s.logged("它的 manifest 没有写要用");
  // One that only trades has a read-only key too, but it is the platform's.
  await s.put(trader());
  await s.run('(await ctx.okx.readAccount({ path: "/api/v5/account/config" }))[0].uid');
  await s.logged("readAccount is not a function");
  await s.run(
    '(await ctx.okx.readMarket({ path: "/api/v5/market/index-tickers", query: { instId: "BTC-USD" } })).length',
  );
  await s.logged("1");
  // One that needs none gets none.
  const none = await s.submit(trader({ access: ["readMarket"] }));
  const asked = { hash: s.front.packages.at(-1)!.hash, keys: { read: s.keys.read } };
  expect((await s.ask("approve", none, asked)).text).toBe("这个策略不需要只读密钥");
  await s.done(s.approve(none));
});

play("an order is signed with the strategy's own key and no other", async (s) => {
  await s.trading();
  const o = await s.buy();
  expect(o.shown.key).toBe(s.keys.trade);
  const signed = await s.signature(o, { key: READ });
  expect((await s.send(...signed)).text).toContain("不是这张单要的密钥");
  expect(s.okx.sent).toEqual([]);
  expect(await s.sign(o)).toMatchObject({ ok: true });
});

play("a key in use stays and one that is not goes for good", async (s) => {
  await s.trading();
  const { trade, read } = s.keys as { trade: string; read: string };
  expect((await s.ask("removeKey", read)).text).toContain("试单");
  expect(await s.ask("rename", read, { name: "日常查询" })).toMatchObject({ ok: true });
  expect(s.front.record("key", read).name).toBe("日常查询");
  expect((await s.ask("rename", read, { name: "trade" })).text).toContain("已经有一把");
  expect((await s.addKey("read", READ, "trade"))[1].text).toContain("已经有一把");
  expect(await s.ask("rename", `account:okx:${ACCOUNT}`, { name: "主账户" })).toMatchObject({
    ok: true,
  });
  for (const k of [trade, read]) expect(s.front.record("key", k).accountName).toBe("主账户");
  s.okx.mode = "lostFilled";
  s.okx.lookupsFail = true;
  await s.sign(await s.buy());
  await s.order("checking");
  expect(await s.command("takeOff")).toMatchObject({ ok: true });
  await s.until(() => s.trader.state === "finishing");
  // What became of the order is still asked with it.
  expect((await s.ask("removeKey", read)).text).toContain("试单");
  expect(s.front.record("key", read).state).toBe("usable");
  s.okx.lookupsFail = false;
  await s.order("filled");
  await s.until(() => s.trader.state === "off");
  expect(await s.ask("removeKey", read)).toMatchObject({ ok: true });
  expect(s.front.record("key", read).state).toBe("removed");
  // It would run on a key that is gone.
  expect(await s.command("start")).toMatchObject({ ok: false });
});

play("a key without a name gets the exchange's or a number", async (s) => {
  await s.up();
  const [first] = await s.addKey("read", READ, "");
  expect(s.front.record("key", first).name).toBe("engine");
  for (const [n, label] of [
    [1, "engine"],
    [2, ""],
    [3, ""],
  ] as const) {
    const key = typed(`read-${n}`, `secret-${n}`, `pass-${n}`);
    s.okx.add(key, { ...s.okx.keys[READ.key!], label });
    const [id, answer] = await s.addKey("read", key, "");
    expect(answer).toMatchObject({ ok: true });
    expect(s.front.record("key", id).name).toBe(`只读 ${n}`);
  }
});

play("an account goes with all its keys or with none", async (s) => {
  await s.trading();
  const states = (): string[] =>
    [s.keys.trade, s.keys.read].map((k) => s.front.record("key", k!).state as string);
  expect((await s.ask("removeKey", `account:okx:${ACCOUNT}`)).text).toContain("试单");
  expect(states()).toEqual(["usable", "usable"]);
  await off(s);
  expect(await s.ask("removeKey", `account:okx:${ACCOUNT}`)).toMatchObject({ ok: true });
  expect(states()).toEqual(["removed", "removed"]);
  expect((await s.ask("removeKey", `account:okx:${ACCOUNT}`)).text).toContain("已经不在了");
});

play("a key deleted at the exchange is seen, said and replaced", async (s) => {
  await s.trading();
  const old = s.keys.read!;
  s.okx.gone.push(READ.key!);
  await s.engine.keys.recheck();
  await s.until(() => s.front.record("key", old).state === "dead");
  await s.until(() =>
    s.front.said.some((t) => t.includes("不能用了") && t.includes("试单 要换一把")),
  );
  expect(s.trader.trouble).toContain("只读密钥不能用");
  await s.press("buy", { size: 1 });
  await s.logged("密钥不能用了");
  // Nor does it close: who pressed is told that nothing came of it.
  const closed = await s.press("sell", { size: 1 });
  expect(closed.ok).toBe(false);
  expect(closed.text).toContain("没有做成");
  // A new key of the same account takes its place, and the strategy goes on.
  s.okx.add(OTHER, s.okx.keys[READ.key!]!);
  const [read, answer] = await s.addKey("read", OTHER);
  expect(answer).toMatchObject({ ok: true });
  const keys = { trade: s.keys.trade, read };
  expect(await s.ask("setKeys", "trader", { keys })).toMatchObject({ ok: true });
  expect(await s.ask("removeKey", old)).toMatchObject({ ok: true });
  expect(await s.sign(await s.buy())).toMatchObject({ ok: true });
});

play(
  "a strategy given other keys loses what it had proposed and closes with the new one",
  async (s) => {
    await s.trading();
    expect(await s.sign(await s.buy())).toMatchObject({ ok: true });
    await s.order("filled");
    await s.done(s.press("sell", { size: 1 }));
    const proposed = await s.order("waiting");
    s.okx.add(OTHER, s.okx.keys[READ.key!]!);
    const [read, answer] = await s.addKey("read", OTHER, "第二把");
    expect(answer).toMatchObject({ ok: true });
    const keys = { trade: s.keys.trade, read };
    expect(await s.ask("setKeys", "trader", { keys })).toMatchObject({ ok: true });
    // It was to be signed with the key before.
    expect(await s.order("void")).toMatchObject({ id: proposed.id, note: "你换了密钥" });
    await s.until(() => s.trader.report.ended.length === 2);
    // The key before answers no more: what was bought under it is read with the new one.
    s.okx.gone.push(READ.key!);
    await s.done(s.press("sell", { size: 1 }));
    const close = await s.order("waiting");
    expect(close.id).not.toBe(proposed.id);
    expect(close.shown.position).toEndWith("→ 0");
    expect(await s.sign(close)).toMatchObject({ ok: true });
    await s.order("filled");
    expect(s.okx.positions.get(INSTRUMENT)).toBe(0);
    expect(s.okx.sent).toHaveLength(2);
  },
);

play("a key typed on another site is refused", async (s) => {
  await s.up();
  const more = {
    name: "x",
    secret: "read",
    capability: "okx",
    signedAt: "2026-01-01T00:00:00.000Z",
  };
  const r = s.request("addKey", crypto.randomUUID(), more);
  const sealed = await s.seal(READ, new Uint8Array());
  // A site under the same domain, for which the owner's passkey would answer too.
  const elsewhere = await s.passkey(r, "https://other.sunshine.test");
  expect((await s.send(r, elsewhere, sealed)).text).toContain("通行密钥");
  expect(s.engine.store.all("exchangeKey")).toEqual([]);
});

for (const code of ["50001", "50011", "50102"])
  play(`an exchange that is busy says nothing of a key: ${code}`, async (s) => {
    await s.trading();
    s.okx.accountCode = code;
    await s.engine.keys.recheck();
    const question = SIGNERS.okx.buildKeyInfoQuery();
    expect(await s.engine.keys.sign(s.keys.read!, question)).toHaveProperty("headers");
    s.okx.add(OTHER, s.okx.keys[READ.key!]!);
    expect((await s.addKey("read", OTHER, "新的"))[1].text).toContain("没有回应");
    s.okx.accountCode = "0";
    expect(await s.sign(await s.buy())).toMatchObject({ ok: true });
    await s.order("filled");
  });
