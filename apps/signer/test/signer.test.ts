import { createPublicKey, generateKeyPairSync } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { verifyChain } from "../src/chain.ts";
import { bodyHash, clientOrderId, seal } from "../src/codec.ts";
import { RETIRED } from "../src/checks.ts";
import { manifestHash } from "../src/contracts.ts";
import { Signer } from "../src/signer.ts";
import type { ItemBody, Order } from "../src/types.ts";
import { FakeVenue, MemoryStore } from "./helpers/fakes.ts";
import { freshStateDb } from "./helpers/state.ts";
import type { StateDb } from "../src/state/db.ts";
import { softPasskey } from "./helpers/passkey.ts";
import { MANIFEST } from "./helpers/world.ts";

const INSTRUMENT = "BTC-USD-261218-92000-P";
const strategyKey = generateKeyPairSync("ed25519").privateKey;
const receiptKey = generateKeyPairSync("ed25519").privateKey;
const passkey = softPasskey();

let store: MemoryStore;
let venue: FakeVenue;
let db: StateDb;
let alerts: string[];
let now: Date;
let nonce: number;

function signer(config: { passkey?: typeof passkey.config | null } = {}): Signer {
  return new Signer({
    store,
    venue,
    db,
    alerts: { alert: (m) => alerts.push(m) },
    receiptKey,
    strategies: new Map([
      [
        "SmaStrike-001",
        {
          publicKey: createPublicKey(strategyKey),
          subaccount: "sma",
          slots: ["main-trade"],
          env: "demo",
        },
      ],
    ]),
    passkey: config.passkey === undefined ? passkey.config : config.passkey,
    rules: { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 },
    now: () => now,
    // The hold has its own tests (hold.test.ts); here an approved item goes out in the same tick.
    holdMs: 0,
  });
}

function submit(
  action: ItemBody["action"],
  key: KeyObject = strategyKey,
  over: Partial<ItemBody> = {},
) {
  const n = nonce++;
  const body: ItemBody = {
    version: 2,
    type: "item",
    strategy: "SmaStrike-001",
    slot: "main-trade",
    request_id: `item-${String(n).padStart(4, "0")}`,
    nonce: n,
    expires_at: "2026-12-08T09:30:00Z",
    env: "demo",
    subaccount: "sma",
    action,
    ...over,
  };
  const sealed = seal(body, key);
  store.addItem(sealed);
  return sealed.id;
}

const order = (over: Partial<Order> = {}): Order => ({
  instrument: INSTRUMENT,
  side: "sell",
  size: "12",
  price: "0.0155",
  ...over,
});
const open = (over: Partial<Order> = {}) => submit({ kind: "open", order: order(over) });
const approve = (id: string) => store.addApproval(id, passkey.approve(id));

beforeEach(async () => {
  store = new MemoryStore();
  venue = new FakeVenue();
  venue.marks.set(INSTRUMENT, "0.016");
  // A manifest's limits are counted in coin: the venue's instrument definition says how much.
  venue.sizes.set(INSTRUMENT, "0.01");
  db = await freshStateDb();
  alerts = [];
  now = new Date("2026-12-08T09:00:00Z");
  nonce = 0;
});

describe("signer", () => {
  it("sends nothing until a human approves, then places once and reports the fill", async () => {
    const s = signer();
    await s.start();
    const id = open();
    await s.tick();
    expect(venue.placed()).toEqual([]);
    approve(id);
    await s.tick();
    expect(venue.placed()).toEqual([`place ${clientOrderId(id)} sell 12@0.0155`]);
    venue.fill(clientOrderId(id), "12", true);
    await s.tick();
    expect(store.statuses(id)).toEqual(["accepted", "sent", "filled"]);
    const last = store.receiptRows.at(-1)!;
    expect(last.body.fill).toEqual({ size: "12", avg_price: "0.0155" });
    expect(verifyChain(store.receiptRows, createPublicKey(receiptKey), null)?.seq).toBe(2);
  });

  it("lets an unapproved item expire", async () => {
    const s = signer();
    await s.start();
    const id = open();
    await s.tick();
    now = new Date("2026-12-08T09:30:00Z");
    await s.tick();
    expect(store.statuses(id)).toEqual(["expired"]);
    approve(id);
    await s.tick();
    expect(venue.placed()).toEqual([]);
  });

  it("runs before a passkey is configured, and places nothing whoever approves", async () => {
    const s = signer({ passkey: null });
    await s.start();
    const id = open();
    approve(id);
    await s.tick();
    expect(venue.placed()).toEqual([]);
    expect(store.statuses(id)).toEqual([]);
    expect(alerts).toHaveLength(1);
  });

  it("ignores an approval made for another item or by another passkey", async () => {
    const s = signer();
    await s.start();
    const id = open();
    store.addApproval(id, passkey.approve("c".repeat(64)));
    store.addApproval(id, softPasskey().approve(id));
    await s.tick();
    expect(venue.placed()).toEqual([]);
    expect(alerts).toHaveLength(2);
  });

  it("rejects forged, replayed and foreign items", async () => {
    const s = signer();
    await s.start();
    const forged = submit(
      { kind: "open", order: order({ price: "0.0157" }) },
      generateKeyPairSync("ed25519").privateKey,
    );
    nonce = 0;
    const first = open();
    nonce = 0;
    const replay = open({ price: "0.016" });
    const other = submit({ kind: "open", order: order() }, strategyKey, { env: "live" });
    store.addItem(store.items[1]!.record);
    await s.tick();
    expect(store.statuses(forged)).toEqual(["rejected"]);
    expect(store.statuses(first)).toEqual([]);
    expect(store.statuses(replay)).toEqual(["rejected"]);
    expect(store.statuses(other)).toEqual(["rejected"]);
  });

  it("rejects what breaks its own rules, whoever approved it", async () => {
    const s = signer();
    await s.start();
    const big = open({ size: "21" });
    const cheap = open({ price: "0.012" });
    const elsewhere = open({ instrument: "ETH-USD-261218-3000-P" });
    await s.tick();
    for (const id of [big, cheap, elsewhere]) expect(store.statuses(id)).toEqual(["rejected"]);
    const ok = open();
    await s.tick();
    venue.marks.set(INSTRUMENT, "0.03");
    approve(ok);
    await s.tick();
    expect(store.statuses(ok)).toEqual(["rejected"]);
    expect(venue.placed()).toEqual([]);
  });

  it("cancels without approval", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    await s.tick();
    const cancel = submit({ kind: "cancel", parent: id });
    await s.tick();
    expect(venue.calls).toContain(`cancel ${clientOrderId(id)}`);
    await s.tick();
    expect(store.statuses(id).at(-1)).toBe("canceled");
    expect(store.statuses(cancel).at(-1)).toBe("canceled");
  });

  it("reprices by cancelling first and sending what is left", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    await s.tick();
    venue.fill(clientOrderId(id), "5", false);
    const reprice = submit({ kind: "reprice", parent: id, price: "0.015" });
    approve(reprice);
    await s.tick();
    expect(venue.placed().at(-1)).toBe(`place ${clientOrderId(reprice)} sell 7@0.015`);
    expect(store.statuses(id).at(-1)).toBe("filled");
    expect(venue.calls.indexOf(`cancel ${clientOrderId(id)}`)).toBeLessThan(
      venue.calls.indexOf(`place ${clientOrderId(reprice)} sell 7@0.015`),
    );
  });

  it("states what an order filled before its reprice in its last receipt's fill", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    await s.tick();
    venue.fill(clientOrderId(id), "5", false);
    const reprice = submit({ kind: "reprice", parent: id, price: "0.015" });
    approve(reprice);
    await s.tick();
    // The engine reports the parent's fill to its node from these fields, never from the wording.
    const last = store.receiptRows.filter((r) => r.body.item === id).at(-1)!;
    expect(last.body.status).toBe("filled");
    expect(last.body.fill).toEqual({ size: "5", avg_price: "0.0155" });
  });

  it("after a crash mid-send, asks the venue instead of sending again", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    venue.nextPlace = "lost-after-create";
    await s.tick();
    expect(store.statuses(id)).toEqual(["accepted", "sent"]);
    expect(venue.placed()).toHaveLength(1);

    // Same again, but the process dies right after handing the order over.
    const id2 = open({ price: "0.0156" });
    approve(id2);
    const crashing = new FakeVenue();
    crashing.marks = venue.marks;
    const placeOnce = crashing.place.bind(crashing);
    crashing.place = async (o) => {
      await placeOnce(o);
      throw new Error("process killed");
    };
    const s2 = new Signer({ ...(s as unknown as { deps: object }).deps, venue: crashing } as never);
    await s2.start();
    await expect(s2.tick()).rejects.toThrow("process killed");
    // The venue has the order; no receipt says so yet.
    expect(crashing.placed()).toHaveLength(1);
    expect(store.statuses(id2)).toEqual(["accepted"]);

    const s3 = new Signer({ ...(s as unknown as { deps: object }).deps, venue: crashing } as never);
    await s3.start();
    expect(crashing.placed()).toHaveLength(1);
    expect(store.statuses(id2)).toEqual(["accepted", "sent"]);
  });

  it("halts when a receipt is changed or the tail is cut", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    await s.tick();
    store.receiptRows.pop();
    const s2 = signer();
    await s2.start();
    expect(s2.halted).toMatch(/remembered head/);
    expect(alerts.at(-1)).toMatch(/chain broken/);
    approve(open());
    await s2.tick();
    expect(venue.placed()).toHaveLength(1);
  });

  it("only reduces risk after losing its local storage", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    await s.tick();
    venue.fill(clientOrderId(id), "12", true);
    await s.tick();
    db = await freshStateDb();
    const s2 = signer();
    await s2.start();
    expect(s2.tightenOnly).toMatch(/lost/);
    const more = open();
    const close = submit({
      kind: "close",
      parent: id,
      order: order({ side: "buy", price: "0.017" }),
    });
    approve(close);
    await s2.tick();
    expect(store.statuses(more)).toEqual(["rejected"]);
    expect(store.statuses(close)).toEqual(["accepted", "sent"]);
  });

  it("treats a venue refusal as final", async () => {
    const s = signer();
    await s.start();
    const id = open();
    approve(id);
    venue.nextPlace = "refuse";
    await s.tick();
    expect(store.statuses(id)).toEqual(["accepted", "rejected"]);
    expect(store.receiptRows.at(-1)?.body.detail).toMatch(/51008/);
  });

  it("keeps the id of a record equal to the hash of its body", () => {
    const body = { a: 1 };
    expect(seal(body, strategyKey).id).toBe(bodyHash(body));
  });
});

describe("strategy registration", () => {
  const newKey = generateKeyPairSync("ed25519").privateKey;
  const rawHex = (k: KeyObject) =>
    createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

  const manifestOf = (strategy: string) => ({ ...MANIFEST, id: strategy, subaccount: "new" });
  function register(
    action: "enable" | "disable",
    over: Record<string, unknown> = {},
    by = passkey,
  ): string {
    const strategy = (over["strategy"] as string | undefined) ?? "New-001";
    const body = {
      version: 2,
      type: "strategy_registration",
      action,
      strategy,
      ...(action === "enable"
        ? { env: "demo", item_public_key: rawHex(newKey), manifest: manifestOf(strategy) }
        : { manifest_hash: manifestHash(manifestOf(strategy)) }),
      nonce: "0f".repeat(16),
      expires_at: "2026-12-08T09:10:00Z",
      ...over,
    };
    const id = bodyHash(body);
    store.addRegistration(id, body, by.approve(id));
    return id;
  }
  const submitNew = (o: Partial<Order> = {}) =>
    submit({ kind: "open", order: order(o) }, newKey, {
      strategy: "New-001",
      subaccount: "new",
      nonce: 0,
    });

  it("trusts a new strategy's key only after a human's passkey puts it live", async () => {
    const s = signer();
    await s.start();
    const early = submitNew({ price: "0.0156" });
    await s.tick();
    expect(store.statuses(early)).toEqual(["rejected"]);

    register("enable", { nonce: "01".repeat(16) }, softPasskey());
    register("enable", { nonce: "02".repeat(16), expires_at: "2026-12-08T10:00:00Z" });
    await s.tick();
    expect(s.registration("New-001")).toBeUndefined();

    register("enable");
    await s.tick();
    expect(s.registration("New-001")?.subaccount).toBe("new");
    const id = submit({ kind: "open", order: order() }, newKey, {
      strategy: "New-001",
      subaccount: "new",
      nonce: 0,
    });
    await s.tick();
    approve(id);
    await s.tick();
    expect(store.statuses(id)).toEqual(["accepted", "sent"]);
    expect(alerts.some((a) => /passkey did not verify/.test(a))).toBe(true);
    expect(alerts.some((a) => /expires too late/.test(a))).toBe(true);
  });

  it("taking a strategy off cancels its orders and refuses its items", async () => {
    const s = signer();
    await s.start();
    register("enable");
    await s.tick();
    const working = submitNew();
    await s.tick();
    approve(working);
    await s.tick();
    const waiting = submit({ kind: "open", order: order() }, newKey, {
      strategy: "New-001",
      subaccount: "new",
      nonce: 1,
    });
    await s.tick();
    register("disable", { nonce: "03".repeat(16) });
    await s.tick();
    expect(store.statuses(working).at(-1)).toBe("canceled");
    expect(store.statuses(waiting).at(-1)).toBe("rejected");
    expect(venue.orders.get(clientOrderId(working))?.live).toBe(false);
    const late = submit({ kind: "open", order: order() }, newKey, {
      strategy: "New-001",
      subaccount: "new",
      nonce: 2,
    });
    await s.tick();
    expect(store.statuses(late)).toEqual(["rejected"]);
    // A restart keeps the decision: it lives in the signer's own storage.
    const again = signer();
    await again.start();
    expect(again.registration("New-001")).toBeUndefined();
  });

  it("refuses version 1; a strategy version 1 put live before trades no more and holds no subaccount", async () => {
    // What a release before version 1 was retired left in the signer's own storage.
    await signer().start();
    await db.commit({
      registry: { "Old-001": { publicKey: rawHex(newKey), subaccount: "new", manifest: null } },
    });
    const s = signer();
    await s.start();
    const v1 = {
      version: 1,
      type: "strategy_registration",
      action: "enable",
      strategy: "Old-001",
      subaccount: "new",
      item_public_key: rawHex(newKey),
      config_hash: "ab".repeat(32),
      nonce: "0e".repeat(16),
      expires_at: "2026-12-08T09:10:00Z",
    };
    const v1Id = bodyHash(v1);
    store.addRegistration(v1Id, v1, passkey.approve(v1Id));
    const old = submit({ kind: "open", order: order() }, newKey, {
      strategy: "Old-001",
      subaccount: "new",
      nonce: 0,
    });
    await s.tick();
    expect(alerts.join("\n")).toMatch(
      "version 1 is retired: a strategy is registered by its manifest",
    );
    expect(store.statuses(old)).toEqual(["rejected"]);
    expect(store.receiptRows.filter((r) => r.body.item === old).at(-1)?.body.detail).toBe(RETIRED);

    register("enable");
    await s.tick();
    expect(s.registration("New-001")?.subaccount).toBe("new");
    register("enable", { strategy: "Next-001", nonce: "0d".repeat(16) });
    await s.tick();
    expect(s.registration("Next-001")).toBeUndefined();
    expect(alerts.join("\n")).toMatch("subaccount new belongs to New-001");
  });
});
