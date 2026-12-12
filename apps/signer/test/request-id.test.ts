// Epic #40, D11: the item is the one record of an order, and a request becomes one item at
// most. A version 2 item carries its strategy's request_id; the signer refuses a second item
// of the same strategy with the same one, from its own database, whatever the item store let in.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId, seal } from "../src/codec.ts";
import type { Manifest } from "../src/contracts.ts";
import type { ItemBody, Order } from "../src/types.ts";
import { freshStateDb } from "./helpers/state.ts";
import { order, passkey, rawHex, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/vectors/manifest.json", import.meta.url), "utf8"),
);
const HOSTED: Manifest = Object.freeze(vectors.valid[0].manifest);
const REMOTE: Manifest = Object.freeze(vectors.valid[1].manifest);
const itemKey = generateKeyPairSync("ed25519").privateKey;

let w: World;
let nonces: Record<string, number>;
let regs: number;
beforeEach(async () => {
  w = await world();
  nonces = {};
  regs = 0;
});

function enable(manifest: Manifest) {
  regs += 1;
  const body = {
    version: 2,
    type: "strategy_registration",
    action: "enable",
    strategy: manifest.id,
    env: "demo",
    manifest,
    item_public_key: rawHex(itemKey),
    nonce: regs.toString(16).padStart(32, "0"),
    expires_at: new Date(w.clock.now.getTime() + 10 * 60_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z"),
  };
  const id = bodyHash(body);
  w.store.addRegistration(id, body, passkey.approve(id));
}

/** The strategy's next item, answering `requestId`. */
function submit(requestId: string, action: ItemBody["action"], manifest = HOSTED): string {
  const nonce = nonces[manifest.id] ?? 0;
  nonces[manifest.id] = nonce + 1;
  const body: ItemBody = {
    version: 2,
    type: "item",
    strategy: manifest.id,
    slot: "main-trade",
    request_id: requestId,
    nonce,
    expires_at: "2026-12-08T09:30:00Z",
    env: "demo",
    subaccount: manifest.subaccount,
    action,
  };
  const sealed = seal(body, itemKey);
  w.store.addItem(sealed);
  return sealed.id;
}

const open = (requestId: string, over: Partial<Order> = {}, manifest = HOSTED) =>
  submit(requestId, { kind: "open", order: order({ size: "1", ...over }) }, manifest);

const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

async function live(...manifests: Manifest[]) {
  const s = w.signer();
  await s.start();
  for (const m of manifests) {
    enable(m);
    await s.tick();
  }
  return s;
}

describe("an item's request id", () => {
  it("refuses a second item of the strategy with a request id used before", async () => {
    const s = await live(HOSTED);
    const first = open("req-0001");
    const second = open("req-0001", { price: "0.0156" });
    await s.tick();
    expect(await w.waiting(first)).toBe(true);
    expect(w.statuses(second)).toEqual(["rejected"]);
    expect(detail(second)).toBe(`request id req-0001 was used before, by item ${first}`);

    w.approve(first);
    w.approve(second);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent"]);
    expect(w.statuses(second)).toEqual(["rejected"]);
    expect(w.venue.placed()).toEqual([`place ${clientOrderId(first)} sell 1@0.0155`]);
  });

  it("refuses it again after a restart", async () => {
    const s = await live(HOSTED);
    const first = open("req-0001");
    await s.tick();
    w.approve(first);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent"]);

    const again = w.signer();
    await again.start();
    const second = open("req-0001", { price: "0.0156" });
    await again.tick();
    expect(w.statuses(second)).toEqual(["rejected"]);
    expect(detail(second)).toBe(`request id req-0001 was used before, by item ${first}`);
    expect(w.venue.placed()).toEqual([`place ${clientOrderId(first)} sell 1@0.0155`]);
  });

  it("refuses it after losing its own database, from the items it handled before", async () => {
    const s = await live(HOSTED);
    const first = open("req-0001");
    await s.tick();
    w.approve(first);
    await s.tick();
    w.venue.fill(clientOrderId(first), "1", true);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent", "filled"]);

    w.db = await freshStateDb();
    const again = w.signer();
    await again.start();
    expect(again.tightenOnly).toMatch(/lost/);
    await again.tick();
    // A close reduces risk, so tighten-only would let it through: only its request id refuses it.
    const close = submit("req-0001", {
      kind: "close",
      parent: first,
      order: order({ size: "1", side: "buy" }),
    });
    await again.tick();
    expect(w.statuses(close)).toEqual(["rejected"]);
    expect(detail(close)).toBe(`request id req-0001 was used before, by item ${first}`);
  });

  it("takes the strategy's next item, with a request id of its own, after refusing one", async () => {
    const s = await live(HOSTED);
    open("req-0001");
    const refused = open("req-0001", { price: "0.0156" });
    const next = open("req-0002", { price: "0.0157" });
    await s.tick();
    expect(w.statuses(refused)).toEqual(["rejected"]);
    expect(await w.waiting(next)).toBe(true);
  });

  it("keeps a request id used by an item it refused for another reason", async () => {
    const s = await live(HOSTED);
    const tooLarge = open("req-0001", { size: "6" });
    await s.tick();
    expect(detail(tooLarge)).toMatch(/size/);
    const retry = open("req-0001");
    await s.tick();
    expect(detail(retry)).toBe(`request id req-0001 was used before, by item ${tooLarge}`);
  });

  it("does not let a record that fails its signature use a request id up", async () => {
    const s = await live(HOSTED);
    const forged = seal(
      {
        version: 2,
        type: "item",
        strategy: HOSTED.id,
        slot: "main-trade",
        request_id: "req-0001",
        nonce: 0,
        expires_at: "2026-12-08T09:30:00Z",
        env: "demo",
        subaccount: HOSTED.subaccount,
        action: { kind: "open", order: order({ size: "1", price: "0.0156" }) },
      },
      generateKeyPairSync("ed25519").privateKey,
    );
    w.store.addItem(forged);
    const real = open("req-0001");
    await s.tick();
    expect(w.statuses(forged.id)).toEqual(["rejected"]);
    expect(await w.waiting(real)).toBe(true);
  });

  it("lets a cancel carry a request id of its own, and refuses one reusing its parent's", async () => {
    const s = await live(HOSTED);
    const first = open("req-0001");
    await s.tick();
    w.approve(first);
    await s.tick();
    const reusing = submit("req-0001", { kind: "cancel", parent: first });
    await s.tick();
    expect(detail(reusing)).toBe(`request id req-0001 was used before, by item ${first}`);
    expect(w.statuses(first)).toEqual(["accepted", "sent"]);

    const cancel = submit("req-0002", { kind: "cancel", parent: first });
    await s.tick();
    await s.tick();
    expect(w.statuses(cancel)).toEqual(["accepted", "canceled"]);
    expect(w.statuses(first)).toEqual(["accepted", "sent", "canceled"]);
  });

  it("lets two strategies use the same request id", async () => {
    const s = await live(HOSTED, REMOTE);
    const hosted = open("req-0001");
    const remote = open("req-0001", {}, REMOTE);
    await s.tick();
    expect(await w.waiting(hosted)).toBe(true);
    expect(await w.waiting(remote)).toBe(true);

    const restarted = w.signer();
    await restarted.start();
    w.approve(hosted);
    w.approve(remote);
    await restarted.tick();
    expect(w.statuses(hosted)).toEqual(["accepted", "sent"]);
    expect(w.statuses(remote)).toEqual(["accepted", "sent"]);
  });

  it("refuses a version 2 item without one", async () => {
    const s = await live(HOSTED);
    const { request_id: _, ...body } = {
      version: 2,
      type: "item",
      strategy: HOSTED.id,
      slot: "main-trade",
      request_id: "",
      nonce: 0,
      expires_at: "2026-12-08T09:30:00Z",
      env: "demo",
      subaccount: HOSTED.subaccount,
      action: { kind: "open", order: order({ size: "1" }) },
    };
    const sealed = seal(body, itemKey);
    w.store.addItem(sealed);
    await s.tick();
    expect(w.statuses(sealed.id)).toEqual(["rejected"]);
    expect(detail(sealed.id)).toMatch(/^schema: .*request_id/);
  });

  it("leaves version 1 items, which have none, as they were", async () => {
    const s = w.signer();
    await s.start();
    const first = w.open();
    const second = w.open({ price: "0.0156" });
    await s.tick();
    w.approve(first);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent"]);

    const again = w.signer();
    await again.start();
    w.approve(second);
    await again.tick();
    expect(w.statuses(second)).toEqual(["accepted", "sent"]);
  });
});
