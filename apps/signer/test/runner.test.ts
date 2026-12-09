// B7: the signer's own database or the item store unreachable: one alert when it starts
// failing, one when it recovers, nothing placed in between, and the work picked up after.
import { describe, expect, it } from "vite-plus/test";
import { Runner } from "../src/runner.ts";
import type { PGlite } from "@electric-sql/pglite";
import { world } from "./helpers/world.ts";

describe("an unreachable item store", () => {
  it("pauses the signer with one alert, places nothing, and resumes with one more", async () => {
    const w = await world();
    let down = false;
    for (const name of [
      "itemsAfter",
      "approvalsAfter",
      "registrationsAfter",
      "receipts",
    ] as const) {
      const real = w.store[name].bind(w.store) as (...a: unknown[]) => Promise<unknown>;
      (w.store as unknown as Record<string, unknown>)[name] = async (...a: unknown[]) => {
        if (down) throw new Error("connect ECONNREFUSED item store");
        return real(...a);
      };
    }
    const pauses: number[] = [];
    const runner = new Runner({
      open: async () => {
        const s = w.signer();
        await s.start();
        return s;
      },
      alerts: { alert: (m) => w.alerts.push(m) },
      sleep: async (ms) => {
        pauses.push(ms);
        w.clock.now = new Date(w.clock.now.getTime() + ms);
        // The store comes back after the third pause.
        if (pauses.length === 3) down = false;
      },
    });
    await runner.run();
    const id = w.open();
    w.approve(id);
    down = true;
    await runner.run();
    expect(pauses).toEqual([2000, 4000, 8000]);
    expect(w.alerts).toEqual([
      "signer paused, placing nothing until it can reach its data: connect ECONNREFUSED item store",
      "signer resumed: its database and the item store answer again",
    ]);
    expect(w.venue.calls).toEqual([]);
    await runner.run();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    expect(w.alerts).toHaveLength(2);
  });
});

describe("the signer's own database unreachable (#48 B4)", () => {
  it("pauses the signer with one alert, places nothing, and resumes with one more", async () => {
    const w = await world();
    let down = false;
    const client = (w.db.db as unknown as { $client: PGlite }).$client as unknown as Record<
      string,
      (...a: unknown[]) => Promise<unknown>
    >;
    for (const name of ["query", "exec", "transaction"]) {
      const real = client[name]!.bind(client);
      client[name] = async (...a: unknown[]) => {
        if (down) throw new Error("connect ECONNREFUSED signer database");
        return real(...a);
      };
    }
    const pauses: number[] = [];
    const runner = new Runner({
      open: async () => {
        const s = w.signer();
        await s.start();
        return s;
      },
      alerts: { alert: (m) => w.alerts.push(m) },
      sleep: async (ms) => {
        pauses.push(ms);
        w.clock.now = new Date(w.clock.now.getTime() + ms);
        if (pauses.length === 3) down = false;
      },
    });
    await runner.run();
    const id = w.open();
    w.approve(id);
    down = true;
    await runner.run();
    expect(pauses).toEqual([2000, 4000, 8000]);
    expect(w.alerts).toEqual([
      "signer paused, placing nothing until it can reach its data: connect ECONNREFUSED signer database",
      "signer resumed: its database and the item store answer again",
    ]);
    expect(w.venue.calls).toEqual([]);
    expect(w.statuses(id)).toEqual([]);
    await runner.run();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    expect(w.alerts).toHaveLength(2);
  });
});
