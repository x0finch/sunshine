// B1: a refused item whose signature verified and whose nonce was the expected one uses that
// nonce up; a forged item or a wrong nonce uses nothing. Otherwise one refusal would stop every
// later item of the strategy, since the engine moves on to the next nonce either way.
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { order, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

let w: World;
beforeEach(async () => {
  w = await world();
});

async function started() {
  const s = w.signer();
  await s.start();
  return s;
}

const refusedFirst: [string, (w: World) => string][] = [
  [
    "expired",
    (w) => w.submit({ kind: "open", order: order() }, { expires_at: "2026-12-08T08:59:00Z" }),
  ],
  ["for an unknown parent", (w) => w.submit({ kind: "cancel", parent: "ab".repeat(32) })],
  ["for another environment", (w) => w.submit({ kind: "open", order: order() }, { env: "live" })],
  [
    // Items written before the rename (2026-12-11) name preview; one still in flight then.
    "naming the environment's retired name",
    (w) => w.submit({ kind: "open", order: order() }, { env: "preview" }),
  ],
  ["breaking the signer's rules", (w) => w.open({ size: "21" })],
];

describe("nonce recovery", () => {
  it.each(refusedFirst)("accepts the next item after one refused as %s", async (_, refused) => {
    const s = await started();
    const first = refused(w);
    const next = w.open();
    await s.tick();
    expect(w.statuses(first)).toEqual(["rejected"]);
    expect(await w.waiting(next)).toBe(true);
    w.approve(next);
    await s.tick();
    expect(w.statuses(next)).toEqual(["accepted", "sent"]);
  });

  it("does not move the expected nonce for a forged item or a wrong nonce", async () => {
    const s = await started();
    const forged = w.submit(
      { kind: "open", order: order() },
      { nonce: 0 },
      generateKeyPairSync("ed25519").privateKey,
    );
    const skipped = w.submit({ kind: "open", order: order({ price: "0.0156" }) }, { nonce: 5 });
    const valid = w.submit({ kind: "open", order: order({ price: "0.0157" }) }, { nonce: 0 });
    await s.tick();
    expect(w.statuses(forged)).toEqual(["rejected"]);
    expect(w.statuses(skipped)).toEqual(["rejected"]);
    expect(await w.waiting(valid)).toBe(true);
  });

  it("keeps a spent nonce spent, and an unspent one unspent, across a restart", async () => {
    const s = await started();
    const expired = w.submit(
      { kind: "open", order: order() },
      { nonce: 0, expires_at: "2026-12-08T08:59:00Z" },
    );
    const forged = w.submit(
      { kind: "open", order: order({ price: "0.0156" }) },
      { nonce: 1 },
      generateKeyPairSync("ed25519").privateKey,
    );
    await s.tick();
    expect(w.statuses(expired)).toEqual(["rejected"]);
    expect(w.statuses(forged)).toEqual(["rejected"]);

    const again = w.signer();
    await again.start();
    const replay = w.submit({ kind: "open", order: order({ price: "0.0157" }) }, { nonce: 0 });
    const next = w.submit({ kind: "open", order: order({ price: "0.0158" }) }, { nonce: 1 });
    await again.tick();
    expect(w.statuses(replay)).toEqual(["rejected"]);
    expect(await w.waiting(next)).toBe(true);
  });
});
