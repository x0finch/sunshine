// B9: the signer's state, its keys and its copy of every item live in its own PostgreSQL database.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { verifyChain } from "../src/chain.ts";
import { clientOrderId } from "../src/codec.ts";
import { MAX_RECORD_BYTES } from "../src/signer.ts";
import type { StateDb } from "../src/state/db.ts";
import { FakeVenue } from "./helpers/fakes.ts";
import { freshStateDb } from "./helpers/state.ts";
import { INSTRUMENT, order, receiptKey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

let w: World;
beforeEach(async () => {
  w = await world();
});

async function copies(db: StateDb) {
  const r = await db.db.execute(sql`SELECT pos, record, state FROM items ORDER BY pos`);
  return (r as unknown as { rows: { pos: number; record: unknown; state: unknown }[] }).rows;
}

/** The signer's own database lost; the human enables SmaStrike-001 again. */
async function lose(): Promise<void> {
  w.db = await freshStateDb();
  w.register("enable");
}

const chainOk = () =>
  verifyChain(w.store.receiptRows, createPublicKey(receiptKey), null)?.seq ?? "no receipts";

describe("the signer's own database", () => {
  it("keeps every record as it came, a refused one included", async () => {
    const s = w.signer();
    await s.start();
    w.store.addItem({ hello: "world" });
    const forged = w.submit(
      { kind: "open", order: order({ price: "0.0157" }) },
      { nonce: 0 },
      generateKeyPairSync("ed25519").privateKey,
    );
    const ok = w.submit({ kind: "open", order: order() }, { nonce: 0 });
    await s.tick();
    const rows = await copies(w.db);
    expect(rows.map((r) => r.record)).toEqual(w.store.items.map((i) => i.record));
    expect(rows.map((r) => r.state)).toEqual(["rejected", "rejected", "awaitingApproval"]);
    expect(w.statuses(forged)).toEqual(["rejected"]);
    expect(w.statuses(ok)).toEqual([]);
  });

  it("checks after a restart a record it stored just before a crash", async () => {
    const s = w.signer();
    await s.start();
    // A close: the signer asks the venue what it holds before it takes one.
    const id = w.submit({ kind: "close", order: order({ side: "buy", price: "0.017" }) });
    const position = w.venue.position.bind(w.venue);
    w.venue.position = async () => {
      throw new Error("process killed");
    };
    await expect(s.tick()).rejects.toThrow("process killed");
    expect((await copies(w.db)).map((r) => r.state)).toEqual(["received"]);
    w.venue.position = position;
    w.venue.positions.set(INSTRUMENT, "-12");
    const again = w.signer();
    await again.start();
    expect(await w.waiting(id)).toBe(true);
    w.approve(id);
    await again.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("keeps an item waiting for approval across a restart, then places it once", async () => {
    const s = w.signer();
    await s.start();
    const id = w.open();
    await s.tick();
    const again = w.signer();
    await again.start();
    w.approve(id);
    await again.tick();
    await again.tick();
    expect(w.venue.placed()).toEqual([`place ${clientOrderId(id)} sell 12@0.0155`]);
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("after a crash between the about-to-place mark and the venue call, asks, then places once", async () => {
    const s = w.signer();
    await s.start();
    const id = w.open();
    w.approve(id);
    const dying = new FakeVenue();
    dying.place = async () => {
      throw new Error("process killed");
    };
    const s1 = w.signer({ venue: dying });
    await s1.start();
    await expect(s1.tick()).rejects.toThrow("process killed");
    expect(w.statuses(id)).toEqual(["accepted"]);

    const s2 = w.signer();
    await s2.start();
    expect(w.venue.calls).toEqual([
      `query ${clientOrderId(id)}`,
      `place ${clientOrderId(id)} sell 12@0.0155`,
    ]);
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    expect(chainOk()).toBe(1);
  });

  it("delivers at restart a receipt it sealed but could not hand to the item store", async () => {
    const s = w.signer();
    await s.start();
    const id = w.open();
    w.approve(id);
    const append = w.store.appendReceipt.bind(w.store);
    w.store.appendReceipt = async () => {
      throw new Error("item store unreachable");
    };
    await expect(s.tick()).rejects.toThrow("item store unreachable");
    expect(w.venue.placed()).toEqual([]);
    w.store.appendReceipt = append;
    const again = w.signer();
    await again.start();
    expect(again.halted).toBeNull();
    // The approval was in its hold when the process stopped: the hold starts again (B7).
    expect(w.statuses(id)).toEqual(["accepted"]);
    expect(w.venue.placed()).toEqual([]);
    await again.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    expect(w.venue.placed()).toHaveLength(1);
    expect(chainOk()).toBe(1);
  });

  it("places nothing when its own database cannot be reached", async () => {
    const s = w.signer();
    await s.start();
    const id = w.open();
    await s.tick();
    w.approve(id);
    await (w.db.db as unknown as { $client: PGlite }).$client.close();
    await expect(s.tick()).rejects.toThrow(/closed/i);
    expect(w.venue.calls.filter((c) => !c.startsWith("query"))).toEqual([]);
    expect(w.statuses(id)).toEqual([]);
  });

  it("keeps only the size of a record over the cap, and refuses it", async () => {
    const s = w.signer();
    await s.start();
    const big = { id: "ab".repeat(32), body: { pad: "x".repeat(MAX_RECORD_BYTES) } };
    w.store.addItem(big);
    await s.tick();
    const [row] = await copies(w.db);
    expect(row?.record).toEqual({ oversize: expect.any(Number) });
    expect(w.statuses("ab".repeat(32))).toEqual(["rejected"]);
    expect(w.store.receiptRows.at(-1)?.body.detail).toMatch(/over 16384/);
  });
});

describe("restarts and lost state at the venue", () => {
  it("after a restart, a second reprice places only what is left, not the open's full size", async () => {
    const s = w.signer();
    await s.start();
    const open = w.open({ size: "10" });
    w.approve(open);
    await s.tick();
    w.venue.fill(clientOrderId(open), "4", false);
    const first = w.submit({ kind: "reprice", parent: open, price: "0.0154" });
    w.approve(first);
    await s.tick();
    expect(w.venue.placed().at(-1)).toBe(`place ${clientOrderId(first)} sell 6@0.0154`);

    const again = w.signer();
    await again.start();
    const second = w.submit({ kind: "reprice", parent: first, price: "0.0153" });
    w.approve(second);
    await again.tick();
    expect(w.venue.placed().at(-1)).toBe(`place ${clientOrderId(second)} sell 6@0.0153`);
  });

  /** An approved item whose placement died with the process, then the signer's database lost. */
  async function approvedThenLost(action: Parameters<World["submit"]>[0], reaches: boolean) {
    const s = w.signer();
    await s.start();
    const id = w.submit(action);
    w.approve(id);
    const dying = new FakeVenue();
    dying.position = (ref) => w.venue.position(ref);
    dying.place = async (o) => {
      if (reaches) await w.venue.place(o);
      throw new Error("process killed");
    };
    const s1 = w.signer({ venue: dying });
    await s1.start();
    await expect(s1.tick()).rejects.toThrow("process killed");
    expect(w.statuses(id)).toEqual(["accepted"]);
    await lose();
    const lost = w.signer();
    await lost.start();
    expect(lost.tightenOnly).toMatch(/lost/);
    return { id, lost };
  }

  it("with its database lost, asks the venue before placing an approved item", async () => {
    const { id } = await approvedThenLost({ kind: "open", order: order() }, true);
    expect(w.venue.calls.at(-1)).toBe(`query ${clientOrderId(id)}`);
    expect(w.venue.placed()).toHaveLength(1);
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("tighten-only never sends an approved open the venue has not seen, but still sends a close", async () => {
    const s = w.signer();
    await s.start();
    const filled = w.open();
    w.approve(filled);
    await s.tick();
    w.venue.fill(clientOrderId(filled), "12", true);
    await s.tick();

    const { id: open } = await approvedThenLost({ kind: "open", order: order() }, false);
    expect(w.venue.placed().filter((p) => p.includes(clientOrderId(open)))).toEqual([]);
    expect(w.statuses(open)).toEqual(["accepted", "rejected"]);
    expect(w.store.receiptRows.at(-1)?.body.detail).toMatch(
      /approved but not placed.*tighten-only/,
    );

    const { id: close } = await approvedThenLost(
      { kind: "close", order: order({ side: "buy", price: "0.017" }) },
      false,
    );
    expect(w.venue.placed().at(-1)).toBe(`place ${clientOrderId(close)} buy 12@0.017`);
    expect(w.statuses(close)).toEqual(["accepted", "sent"]);
  });
});

describe("a tighten-only signer and a working order (#48 B1)", () => {
  it("withholds a reprice of it and still passes a cancel", async () => {
    const s = w.signer();
    await s.start();
    const working = w.open();
    w.approve(working);
    await s.tick();
    expect(w.statuses(working)).toEqual(["accepted", "sent"]);
    await lose();
    const lost = w.signer();
    await lost.start();
    expect(lost.tightenOnly).toMatch(/lost/);
    const before = [...w.venue.calls];

    const reprice = w.submit({ kind: "reprice", parent: working, price: "0.0175" });
    w.approve(reprice);
    await lost.tick();
    await lost.tick();
    // Refused at its first check, before anything else is done with it.
    expect(w.statuses(reprice)).toEqual(["rejected"]);
    const about = w.store.receiptRows.filter((r) => r.body.item === reprice);
    expect(about.map((r) => r.body.detail)).toEqual(["tighten-only: local storage was lost"]);
    // Nothing reached the venue but status queries: the working order is neither cancelled
    // nor replaced.
    const acted = () => w.venue.calls.slice(before.length).filter((c) => !c.startsWith("query"));
    expect(acted()).toEqual([]);

    const cancel = w.submit({ kind: "cancel", parent: working });
    await lost.tick();
    expect(acted()).toEqual([`cancel ${clientOrderId(working)}`]);
    expect(w.statuses(cancel).at(-1)).not.toBe("rejected");
  });
});

describe("a cancel cut short by a crash", () => {
  it("is sent again after the signer's database is lost, with no hold and no query", async () => {
    const s = w.signer();
    await s.start();
    const working = w.open();
    w.approve(working);
    await s.tick();
    const cancel = w.submit({ kind: "cancel", parent: working });
    const dying = new FakeVenue();
    dying.query = (ref) => w.venue.query(ref);
    dying.cancel = async () => {
      throw new Error("process killed");
    };
    const s1 = w.signer({ venue: dying });
    await s1.start();
    await expect(s1.tick()).rejects.toThrow("process killed");
    expect(w.statuses(cancel)).toEqual(["accepted"]);
    await lose();
    const before = w.venue.calls.length;
    const lost = w.signer();
    await lost.start();
    expect(w.venue.calls.slice(before)).toContain(`cancel ${clientOrderId(working)}`);
    expect(lost.statusOf(cancel)).not.toBe("holding");
  });
});

describe("a rebuild cut short", () => {
  it("starts again after a crash, without taking the items it had for new", async () => {
    const s = w.signer();
    await s.start();
    const working = w.open();
    w.approve(working);
    await s.tick();
    expect(w.statuses(working)).toEqual(["accepted", "sent"]);
    await lose();
    const itemsAfter = w.store.itemsAfter.bind(w.store);
    w.store.itemsAfter = async () => {
      throw new Error("item store blip");
    };
    await expect(w.signer().start()).rejects.toThrow("item store blip");
    w.store.itemsAfter = itemsAfter;
    const again = w.signer();
    await again.start();
    await again.tick();
    expect(again.tightenOnly).toMatch(/lost/);
    expect(w.statuses(working)).toEqual(["accepted", "sent"]);
  });
});
