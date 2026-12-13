// What the signer decides about a human's registrations is a receipt in its own chain: held with
// the end of its hold, again after a restart inside it, then applied, undone or refused.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { Signer } from "../src/signer.ts";
import { UID, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;

let w: World;
let s: Signer;

async function restart(): Promise<void> {
  s = w.signer({ holdMs: HOLD });
  await s.start();
}

const tick = () => s.tick();

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

beforeEach(async () => {
  w = await world();
  // SmaStrike-001 is known only by registration here.
  await w.db.commit({ registry: { "SmaStrike-001": null } });
  await restart();
});

/** The enable of SmaStrike-001, applied at once with place now. */
async function enabled(): Promise<void> {
  const reg = w.register("enable");
  await tick();
  await w.tap("now", reg);
  await tick();
}

describe("what the signer decides about a registration is a receipt in its chain", () => {
  const decisions = () =>
    w.store.receiptRows
      .map((r) => r.body)
      .filter((b) => b.registration !== undefined)
      .map(({ seq: _seq, prev: _prev, version: _v, type: _t, ...rest }) => rest);
  const at = (ms: number) =>
    new Date(Date.parse("2026-12-08T09:00:00Z") + ms).toISOString().replace(/\.\d{3}Z$/, "Z");

  it("an enable: held with the end of its hold, again after a restart, then applied", async () => {
    const reg = w.register("enable");
    await tick();
    later(4000);
    await restart();
    later(HOLD);
    await tick();
    expect(decisions()).toEqual([
      {
        ts: at(0),
        status: "held",
        registration: reg,
        strategy: "SmaStrike-001",
        hold_ends: at(HOLD),
      },
      {
        ts: at(4000),
        status: "held",
        registration: reg,
        strategy: "SmaStrike-001",
        hold_ends: at(4000 + HOLD),
      },
      {
        ts: at(4000 + HOLD),
        status: "applied",
        registration: reg,
        strategy: "SmaStrike-001",
        detail: `SmaStrike-001 is live on uid ${UID}`,
      },
    ]);
  });

  it("an undone enable and one refused at verification, with the reason", async () => {
    const reg = w.register("enable");
    await tick();
    await w.tap("undo", reg);
    await tick();
    const late = w.register("enable", { expires_at: "2026-12-08T10:00:00Z" });
    await tick();
    expect(decisions().map((d) => [d.registration, d.status, d.detail])).toEqual([
      [reg, "held", undefined],
      [reg, "undone", undefined],
      [late, "refused", "expires too late"],
    ]);
  });

  it("the chain with these receipts verifies after a restart", async () => {
    await enabled();
    w.register("disable");
    await tick();
    later(HOLD);
    await tick();
    await restart();
    expect(s.halted).toBeNull();
  });
});
