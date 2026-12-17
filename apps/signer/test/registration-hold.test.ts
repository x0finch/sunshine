// A strategy registration (enable or disable) is held like an approved item before the
// signer applies it, with the same two buttons. Here the strategy is known only by registration.
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { FakeVenue } from "./helpers/fakes.ts";
import { clientOrderId } from "../src/codec.ts";
import { manifestHash } from "../src/contracts.ts";
import { shortCode } from "../src/shortcode.ts";
import type { Signer } from "../src/signer.ts";
import { MANIFEST, TRADE_KEY, UID, order, rawHex, strategyKey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;
// A second strategy, enabled before: its items must not wait for SmaStrike-001's enable.
const otherKey = generateKeyPairSync("ed25519").privateKey;

let w: World;
let s: Signer;
beforeEach(async () => {
  w = await world();
  // SmaStrike-001 taken off earlier; Other-1 live on a subaccount of its own.
  await w.db.commit({
    registry: {
      "SmaStrike-001": null,
      "Other-1": {
        publicKey: rawHex(otherKey),
        manifest: { ...MANIFEST, id: "Other-1" },
        env: "demo",
        tradeKey: "99".repeat(32),
        uid: "448877",
      },
    },
  });
  s = w.signer({ holdMs: HOLD });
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
  it("shows in one sentence what it puts live, and no key material", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.bot.idle();
    const confirmations = w.telegram.calls
      .filter((c) => c.params.reply_markup !== undefined)
      .map((c) => String(c.params.text));
    expect(confirmations).toEqual([
      `启用 SmaStrike-001（模拟盘）：远程策略，交易密钥 ${TRADE_KEY.slice(0, 12)}，子账户 UID ${UID}（${shortCode(reg)}），10 秒后生效，可撤销或立即生效。`,
    ]);
    for (const text of confirmations) expect(text).not.toContain(rawHex(strategyKey));
  });

  it("names the hosts its code may send data to, besides the venue", async () => {
    const hosts = ["www.deribit.com", "api.alternative.me"];
    const reg = w.register("enable", {
      manifest: { ...MANIFEST, code: { hash: "ab".repeat(32), entry: "strategy:Strategy", hosts } },
    });
    await s.tick();
    await w.bot.idle();
    expect(w.telegram.calls.map((c) => String(c.params.text))).toContain(
      `启用 SmaStrike-001（模拟盘）：代码可向 www.deribit.com、api.alternative.me 发送数据，交易密钥 ${TRADE_KEY.slice(0, 12)}，子账户 UID ${UID}（${shortCode(reg)}），10 秒后生效，可撤销或立即生效。`,
    );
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
      `${shortCode(reg)} 已生效：SmaStrike-001 is live on uid ${UID}`,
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
    const again = w.signer({ holdMs: HOLD });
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
      { strategy: "Other-1", nonce: 0 },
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
    const again = w.signer({ holdMs: HOLD });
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

describe("an enable whose key changed during its hold", () => {
  it("is refused as the hold ends, and the strategy is not put live", async () => {
    const reg = w.register("enable");
    await s.tick();
    w.keys.refusal = "the trade key is not in the library";
    later(HOLD);
    await s.tick();
    expect(await registered()).toBe(false);
    const last = w.store.receiptRows.filter((r) => r.body.registration === reg).at(-1)?.body;
    expect(last).toMatchObject({
      status: "refused",
      detail: "the trade key is not in the library",
    });
  });
});

describe("an enable stored behind another strategy's hold", () => {
  it("makes its strategy's items wait for it, not refuse them as unregistered", async () => {
    const other = w.register("disable", {
      strategy: "Other-1",
      manifest_hash: manifestHash({ ...MANIFEST, id: "Other-1" }),
    });
    await s.tick();
    w.register("enable");
    const id = w.open();
    await s.tick();
    expect(await w.untouched(id)).toBe(true);
    await w.tap("now", other);
    await s.tick();
    later(HOLD);
    await s.tick();
    expect(await w.waiting(id)).toBe(true);
  });
});

describe("a strategy whose key the venue refused", () => {
  it("has its items refused before anyone is asked to approve them, and its cancels taken", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    const working = w.open();
    w.approve(working);
    await s.tick();
    later(HOLD);
    await s.tick();
    w.venue.cancelOnly.add("SmaStrike-001");
    const open = w.open({ price: "0.0157" });
    await s.tick();
    expect(w.statuses(open)).toEqual(["rejected"]);
    expect(detail(open)).toMatch(/may only query and cancel/);
    const cancel = w.submit({ kind: "cancel", parent: working });
    await s.tick();
    expect(w.statuses(cancel).at(-1)).not.toBe("rejected");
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

  it("cancels an order that reaches the venue only after the strategy is off", async () => {
    await live();
    // Sent as the disable applies, but its answer is lost: the signer does not know it is there.
    const late = w.open({ price: "0.0157" });
    w.approve(late);
    await s.tick();
    later(HOLD);
    w.venue.nextPlace = "lost-after-create";
    w.venue.query = async () => ({ kind: "failed" });
    const reg = w.register("disable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    expect(await registered()).toBe(false);
    expect(w.venue.calls).not.toContain(`cancel ${clientOrderId(late)}`);
    // The venue answers again: the order is there, and it is taken down.
    w.venue.query = FakeVenue.prototype.query.bind(w.venue);
    await s.tick();
    await s.tick();
    expect(w.venue.calls).toContain(`cancel ${clientOrderId(late)}`);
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
