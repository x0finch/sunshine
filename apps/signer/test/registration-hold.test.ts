// B8: a strategy registration (enable or disable) is held like an approved item before the
// signer applies it, with the same two buttons. Here the strategy is known only by registration.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
import { shortCode } from "../src/shortcode.ts";
import type { Signer } from "../src/signer.ts";
import { order, rawHex, strategyKey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;

let w: World;
let s: Signer;
beforeEach(async () => {
  w = await world();
  s = w.signer({ holdMs: HOLD, strategies: new Map() });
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
  it("leaves the strategy unregistered until its hold ends", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.bot.idle();
    expect(w.telegram.sent()[0]).toBe(
      [
        `启用策略 ${shortCode(reg)}`,
        "策略 SmaStrike-001 · 子账户 sma",
        `配置 ${shortCode("ab".repeat(32))}`,
        "已验证。10 秒后生效，可撤销或立即生效。",
      ].join("\n"),
    );
    expect(w.telegram.sent()[0]).not.toContain(rawHex(strategyKey));
    later(HOLD - 1000);
    expect(await registered()).toBe(false);
    later(1000);
    await s.tick();
    // The refused item above spent no nonce, so the next one starts at 0 again.
    const id = w.submit({ kind: "open", order: orderOf("0.0156") }, { nonce: 0 });
    await s.tick();
    expect(s.statusOf(id)).toBe("awaitingApproval");
    await w.bot.idle();
    expect(w.telegram.edits().at(-1)?.text).toBe(
      `${shortCode(reg)}\n已生效：SmaStrike-001 is live on sma`,
    );
  });

  it("undone never registers and cannot be applied later, after a restart either", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.tap("undo", reg);
    await s.tick();
    later(HOLD);
    expect(await registered()).toBe(false);
    const again = w.signer({ holdMs: HOLD, strategies: new Map() });
    await again.start();
    later(HOLD);
    await again.tick();
    s = again;
    expect(await registered()).toBe(false);
    await w.bot.idle();
    expect(w.telegram.edits().map((e) => e.text)).toEqual([`${shortCode(reg)}\n已撤销，未生效`]);
  });

  it("place now applies it at once", async () => {
    const reg = w.register("enable");
    await s.tick();
    await w.tap("now", reg);
    await s.tick();
    expect(await registered()).toBe(true);
  });

  it("restarts its hold in full after a restart inside it", async () => {
    w.register("enable");
    await s.tick();
    later(HOLD - 1000);
    const again = w.signer({ holdMs: HOLD, strategies: new Map() });
    await again.start();
    await again.tick();
    s = again;
    later(HOLD - 1000);
    expect(await registered()).toBe(false);
    later(1000);
    await s.tick();
    const id = w.submit({ kind: "open", order: orderOf("0.0156") }, { nonce: 0 });
    await s.tick();
    expect(s.statusOf(id)).toBe("awaitingApproval");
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
    expect(s.statusOf(during)).toBe("awaitingApproval");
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
    expect(s.statusOf(working)).toEqual({ atVenue: "working" });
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

const orderOf = (price: string) => order({ price });
