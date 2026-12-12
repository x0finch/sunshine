// B8: a strategy registration (enable or disable) is held like an approved item before the
// signer applies it, with the same two buttons. Here the strategy is known only by registration.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
import { manifestHash } from "../src/contracts.ts";
import { shortCode } from "../src/shortcode.ts";
import type { Signer, StrategyConfig } from "../src/signer.ts";
import { MANIFEST, order, rawHex, strategyKey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;
// A second strategy, from the deploy config: its items must not wait for SmaStrike-001's enable.
const otherKey = generateKeyPairSync("ed25519").privateKey;
const OTHER: [string, StrategyConfig] = [
  "Other-1",
  { publicKey: createPublicKey(otherKey), subaccount: "oth", slots: ["main-trade"], env: "demo" },
];

let w: World;
let s: Signer;
beforeEach(async () => {
  w = await world();
  s = w.signer({ holdMs: HOLD, strategies: new Map([OTHER]) });
  await s.start();
});

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

/** An item of the strategy: whether the signer takes it as registered. */
async function registered(): Promise<boolean> {
  const id = w.open();
  await s.tick();
  return !/not registered/.test(detail(id) ?? "");
}

describe("an enable", () => {
  it("shows what it puts live, limits included, and no key material", async () => {
    const plain = w.register("enable");
    await s.tick();
    await w.tap("now", plain);
    await s.tick();
    const limited = w.register("enable", {
      limits: {
        instruments: ["BTC-USD-261218-"],
        max_size: "5",
        price_band: "0.05",
        max_orders_per_day: 3,
      },
    });
    await s.tick();
    // What the second enable carries: the manifest with those limits, replacing the first.
    const narrowed = {
      ...MANIFEST,
      limits: {
        ...MANIFEST.limits,
        instruments: ["BTC-USD-261218-"],
        max_size: "5",
        price_band: "0.05",
        max_orders_per_day: 3,
      },
      previous: manifestHash(MANIFEST),
    };
    await w.bot.idle();
    const confirmations = w.telegram.calls
      .filter((c) => c.params.reply_markup !== undefined)
      .map((c) => String(c.params.text));
    expect(confirmations).toEqual([
      [
        `启用策略（模拟盘）${shortCode(plain)}`,
        "策略 SmaStrike-001 · 子账户 sma（UID 448801）",
        "模式 远程（订单经 MCP 提交）",
        `策略描述 ${shortCode(manifestHash(MANIFEST))}`,
        "交易密钥槽 main-trade",
        "限额 品种前缀 BTC-USD-",
        "限额 单笔最大 20 张 · 价格带 0.2",
        "限额 每日开仓 1000 单（UTC）",
        "限额 累计持仓 100000 张 · 累计名义 100000（币）",
        "已验证。10 秒后生效，可撤销或立即生效。",
      ].join("\n"),
      [
        `启用策略（模拟盘）${shortCode(limited)}`,
        "策略 SmaStrike-001 · 子账户 sma（UID 448801）",
        "模式 远程（订单经 MCP 提交）",
        `策略描述 ${shortCode(manifestHash(narrowed))}`,
        "交易密钥槽 main-trade",
        "限额 品种前缀 BTC-USD-261218-",
        "限额 单笔最大 5 张 · 价格带 0.05",
        "限额 每日开仓 3 单（UTC）",
        "限额 累计持仓 100000 张 · 累计名义 100000（币）",
        "已验证。10 秒后生效，可撤销或立即生效。",
      ].join("\n"),
    ]);
    for (const text of confirmations) expect(text).not.toContain(rawHex(strategyKey));
  });

  it("makes its strategy's items wait, with no receipt, until its hold ends", async () => {
    const reg = w.register("enable");
    await s.tick();
    const id = w.open();
    w.approve(id);
    await s.tick();
    later(HOLD - 1000);
    await s.tick();
    expect(w.statuses(id)).toEqual([]);
    expect(await w.untouched(id)).toBe(true);
    later(1000);
    await s.tick();
    // Checked when the hold ended: its digest, then the approval that came early, then its hold.
    expect(await w.held(id)).toBe(true);
    await w.bot.idle();
    expect(w.telegram.sent().filter((t) => t.includes("待批准"))).toHaveLength(1);
    expect(w.telegram.edits()[0]?.text).toBe(
      `${shortCode(reg)}\n已生效：SmaStrike-001 is live on sma`,
    );
  });

  it("undone, refuses the items that waited for it as unregistered, and never registers", async () => {
    const reg = w.register("enable");
    await s.tick();
    const id = w.open();
    await s.tick();
    await w.tap("undo", reg);
    await s.tick();
    expect(w.statuses(id)).toEqual(["rejected"]);
    expect(detail(id)).toBe("strategy SmaStrike-001 is not registered");
    later(HOLD);
    const again = w.signer({ holdMs: HOLD, strategies: new Map([OTHER]) });
    await again.start();
    await again.tick();
    s = again;
    const after = w.open({ price: "0.0156" });
    await s.tick();
    expect(detail(after)).toBe("strategy SmaStrike-001 is not registered");
  });

  it("does not delay another strategy's items", async () => {
    w.register("enable");
    await s.tick();
    const other = w.submit(
      { kind: "open", order: order() },
      { strategy: "Other-1", subaccount: "oth", nonce: 0 },
      otherKey,
    );
    await s.tick();
    expect(await w.waiting(other)).toBe(true);
  });

  it("makes its strategy's items wait across a restart inside its hold", async () => {
    w.register("enable");
    await s.tick();
    const id = w.open();
    await s.tick();
    later(HOLD - 1000);
    const again = w.signer({ holdMs: HOLD, strategies: new Map([OTHER]) });
    await again.start();
    await again.tick();
    s = again;
    later(HOLD - 1000);
    await s.tick();
    expect(w.statuses(id)).toEqual([]);
    expect(await w.untouched(id)).toBe(true);
    later(1000);
    await s.tick();
    expect(await w.waiting(id)).toBe(true);
  });

  it("place now applies it at once", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    expect(await registered()).toBe(true);
  });
});

describe("the environment of an enable", () => {
  it("is where the strategy's items must go: a demo item of a live strategy is refused", async () => {
    const reg = w.register("enable", { env: "live" });
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    const id = w.open();
    await s.tick();
    expect(detail(id)).toMatch(/item is for demo, SmaStrike-001 is enabled for live/);
  });

  it("cannot change while the strategy is live: it is taken off first", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    w.register("enable", { env: "live" });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(
      /is live for demo: take it off before enabling it for live/,
    );
    // Still live for demo: its demo items are taken.
    expect(await registered()).toBe(true);
  });
});

describe("a disable", () => {
  async function live(): Promise<string> {
    const reg = w.register("enable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    const id = w.open();
    w.approve(id);
    await s.tick();
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    return id;
  }

  it("takes effect only when its hold ends: orders stay and items are taken until then", async () => {
    const working = await live();
    w.register("disable");
    await s.tick();
    const during = w.open({ price: "0.0156" });
    await s.tick();
    expect(await w.waiting(during)).toBe(true);
    expect(w.venue.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
    later(HOLD);
    await s.tick();
    expect(w.venue.calls).toContain(`cancel ${clientOrderId(working)}`);
    expect(w.statuses(during)).toEqual(["rejected"]);
    expect(await registered()).toBe(false);
  });

  it("place now takes it off at once", async () => {
    const working = await live();
    const reg = w.register("disable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    expect(w.venue.calls).toContain(`cancel ${clientOrderId(working)}`);
  });

  it("undone leaves the strategy registered and its orders working", async () => {
    const working = await live();
    const reg = w.register("disable");
    await s.tick();
    await w.tap("undo", reg);
    await s.tick();
    later(HOLD);
    await s.tick();
    expect(w.venue.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
    expect(w.statuses(working)).toEqual(["accepted", "sent"]);
    expect(await registered()).toBe(true);
  });
});

it("a registration that fails verification is an alert, and nothing is held", async () => {
  const reg = w.register("enable", { expires_at: "2026-12-08T10:00:00Z" });
  await s.tick();
  expect(w.alerts).toEqual([`registration ${reg.slice(0, 12)}: refused: expires too late`]);
  await w.bot.idle();
  expect(w.telegram.calls.filter((c) => c.params.reply_markup !== undefined)).toEqual([]);
});
