import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clientOrderId, seal } from "../src/codec.ts";
import { Signer } from "../src/signer.ts";
import { PgItemStore } from "../src/store/pg.ts";
import type { ItemBody } from "../src/types.ts";
import { StateDb } from "../src/state/db.ts";
import { asRole, freshSignerDb, freshStore } from "./helpers/db.ts";
import { FakeVenue } from "./helpers/fakes.ts";
import { softPasskey } from "./helpers/passkey.ts";

const INSTRUMENT = "BTC-USD-261218-92000-P";
const strategyKey = generateKeyPairSync("ed25519").privateKey;
const receiptKey = generateKeyPairSync("ed25519").privateKey;
const passkey = softPasskey();

let db: { url: string; drop: () => Promise<void> };
let own: { url: string; drop: () => Promise<void> };
let signerUrl: string;
let ownUrl: string;
const as = (url: string, user: string) => {
  const u = new URL(url);
  u.username = user;
  return u.toString();
};
beforeAll(async () => {
  db = await freshStore();
  own = await freshSignerDb();
  await asRole(db.url, "postgres", "ALTER ROLE item_signer LOGIN");
  await asRole(own.url, "postgres", "ALTER ROLE signer_state LOGIN");
  signerUrl = as(db.url, "item_signer");
  ownUrl = as(own.url, "signer_state");
});
afterAll(async () => {
  await asRole(db.url, "postgres", "ALTER ROLE item_signer NOLOGIN");
  await asRole(own.url, "postgres", "ALTER ROLE signer_state NOLOGIN");
  await db.drop();
  await own.drop();
});

function build(pool: pg.Pool, venue: FakeVenue, state: StateDb, alerts: string[]) {
  return new Signer({
    store: new PgItemStore(pool),
    venue,
    db: state,
    alerts: { alert: (m) => alerts.push(m) },
    receiptKey,
    env: "preview",
    strategies: new Map([
      [
        "SmaStrike-001",
        { publicKey: createPublicKey(strategyKey), subaccount: "sma", slots: ["main-trade"] },
      ],
    ]),
    passkey: passkey.config,
    rules: { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 },
    now: () => new Date("2026-12-08T09:00:00Z"),
    holdMs: 0,
  });
}

describe("signer on PostgreSQL", () => {
  it("takes an engine item and a console approval, places it and writes a chain the next start accepts", async () => {
    const body: ItemBody = {
      version: 2,
      type: "item",
      strategy: "SmaStrike-001",
      slot: "main-trade",
      request_id: "item-0000",
      nonce: 0,
      expires_at: "2026-12-08T09:30:00Z",
      env: "preview",
      subaccount: "sma",
      action: {
        kind: "open",
        order: { instrument: INSTRUMENT, side: "sell", size: "12", price: "0.0155" },
      },
    };
    const item = seal(body, strategyKey);
    await asRole(
      db.url,
      "item_engine",
      "INSERT INTO items (id, strategy, nonce, body, signature) VALUES ($1,$2,$3,$4,$5)",
      [item.id, "SmaStrike-001", 0, JSON.stringify(item.body), item.signature],
    );
    const a = passkey.approve(item.id);
    await asRole(
      db.url,
      "item_console",
      "INSERT INTO approvals (item, credential_id, authenticator_data, client_data_json, signature) VALUES ($1,$2,$3,$4,$5)",
      [item.id, a.credentialId, a.authenticatorData, a.clientDataJson, a.signature],
    );

    const pool = new pg.Pool({ connectionString: signerUrl, max: 2 });
    const venue = new FakeVenue();
    venue.marks.set(INSTRUMENT, "0.016");
    const statePool = new pg.Pool({ connectionString: ownUrl, max: 2 });
    const local = new StateDb(drizzle(statePool));
    const alerts: string[] = [];
    let woken = 0;
    const store = new PgItemStore(pool);
    const stop = await store.listen(() => woken++);
    const s = build(pool, venue, local, alerts);
    await s.start();
    await s.tick();
    expect(venue.placed()).toEqual([`place ${clientOrderId(item.id)} sell 12@0.0155`]);
    venue.fill(clientOrderId(item.id), "12", true);
    await s.tick();
    const statuses = (await store.receipts()).map((r) => r.body.status);
    expect(statuses).toEqual(["accepted", "sent", "filled"]);

    await asRole(
      db.url,
      "item_console",
      "INSERT INTO approvals (item, credential_id, authenticator_data, client_data_json, signature) VALUES ($1,'x','x','x','x')",
      [item.id],
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(woken).toBeGreaterThan(0);
    await stop();

    const again = build(pool, venue, local, alerts);
    await again.start();
    expect(again.halted).toBeNull();
    expect(again.statusOf(item.id)).toBe("filled");

    // Someone with the owner's account drops the guard and rewrites a receipt.
    await asRole(db.url, "postgres", "ALTER TABLE receipts DISABLE TRIGGER receipts_append_only");
    await asRole(
      db.url,
      "postgres",
      "UPDATE receipts SET body = jsonb_set(body, '{status}', '\"rejected\"') WHERE seq = 2",
    );
    const tampered = build(pool, venue, local, alerts);
    await tampered.start();
    expect(tampered.halted).toMatch(/bad signature/);
    await pool.end();
    await statePool.end();
  });
});
