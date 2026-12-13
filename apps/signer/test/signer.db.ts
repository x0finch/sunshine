import { generateKeyPairSync } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId, seal } from "../src/codec.ts";
import { keyId, type LibraryKeyAdd } from "../src/contracts.ts";
import { envelopeHash, sealEnvelope } from "../src/intake.ts";
import { LibraryIntake } from "../src/library.ts";
import { VenueBook } from "../src/okx.ts";
import { Signer } from "../src/signer.ts";
import { PgItemStore } from "../src/store/pg.ts";
import type { ItemBody } from "../src/types.ts";
import { StateDb } from "../src/state/db.ts";
import { asRole, freshSignerDb, freshStore } from "./helpers/db.ts";
import { FakeVenue, demoKeys } from "./helpers/fakes.ts";
import { softPasskey } from "./helpers/passkey.ts";
import { MANIFEST, TRADE_KEY, UID, rawHex } from "./helpers/world.ts";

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
    passkey: passkey.config,
    now: () => new Date("2026-12-08T09:00:00Z"),
    holdMs: 0,
  });
}

describe("signer on PostgreSQL", () => {
  it("takes an engine item and a console approval, places it and writes a chain the next start accepts", async () => {
    const body: ItemBody = {
      version: 3,
      type: "item",
      strategy: "SmaStrike-001",
      request_id: "item-0000",
      nonce: 0,
      expires_at: "2026-12-08T09:30:00Z",
      env: "demo",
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
    const statePool = new pg.Pool({ connectionString: ownUrl, max: 2 });
    const local = new StateDb(drizzle(statePool));
    // SmaStrike-001 is live, as a human's earlier enable left it.
    await local.commit({
      meta: { head: null, tightenOnly: null, registrationPos: 0, rebuild: null },
      registry: {
        "SmaStrike-001": {
          publicKey: rawHex(strategyKey),
          manifest: MANIFEST,
          env: "demo",
          tradeKey: TRADE_KEY,
          uid: UID,
        },
      },
    });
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

describe("the key library on PostgreSQL", () => {
  it("takes a console's add, stores it sealed in the signer's own database and reports it to the console", async () => {
    const intake = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = intake.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const key = { apiKey: "ak-db-1", secret: "sk-db-1", passphrase: "pp-db-1" };
    const envelope = sealEnvelope(key, "signer", spki);
    const body: LibraryKeyAdd = {
      version: 1,
      type: "library_key",
      action: "add",
      venue: "okx",
      key_id: keyId(key.apiKey),
      recipient: "signer",
      envelope: envelopeHash(envelope),
      nonce: "ab".repeat(16),
      expires_at: "2026-12-08T09:10:00Z",
    };
    const id = bodyHash({ ...body });
    const a = passkey.approve(id);
    await asRole(
      db.url,
      "item_console",
      "INSERT INTO key_requests (id, recipient, role, body, envelope, credential_id, " +
        "authenticator_data, client_data_json, signature) VALUES ($1,'signer','library',$2,$3,$4,$5,$6,$7)",
      [id, body, envelope, a.credentialId, a.authenticatorData, a.clientDataJson, a.signature],
    );
    const pool = new pg.Pool({ connectionString: signerUrl, max: 2 });
    const statePool = new pg.Pool({ connectionString: ownUrl, max: 2 });
    const venues = new VenueBook(
      demoKeys({
        demo: true,
        fetch: (async () =>
          new Response(
            JSON.stringify({
              code: "0",
              msg: "",
              data: [
                {
                  perm: "read_only,trade",
                  ip: "203.0.113.7",
                  uid: "448811",
                  mainUid: "448800",
                  label: "sun-trade",
                  type: "1",
                },
              ],
            }),
          )) as typeof fetch,
      }),
    );
    const library = new LibraryIntake({
      store: new PgItemStore(pool),
      db: new StateDb(drizzle(statePool)),
      masterKey: "11".repeat(32),
      venues,
      intakeKey: intake.privateKey,
      passkey: passkey.config,
      egressIps: ["203.0.113.7"],
      alerts: { alert: () => {} },
      now: () => new Date("2026-12-08T09:00:00Z"),
    });
    await library.tick();
    const shown = await asRole(
      db.url,
      "item_console",
      "SELECT key_id, state, request, uid, is_main, perm, ip, okx_label, acct_type FROM library_status",
    );
    expect(shown.rows).toEqual([
      {
        key_id: keyId(key.apiKey),
        state: "stored",
        request: id,
        uid: "448811",
        is_main: false,
        perm: ["read_only", "trade"],
        ip: ["203.0.113.7"],
        okx_label: "sun-trade",
        acct_type: "1",
      },
    ]);
    const left = await asRole(db.url, "postgres", "SELECT count(*)::int AS n FROM key_requests");
    expect(left.rows[0].n).toBe(0);
    const sealed = await asRole(own.url, "postgres", "SELECT * FROM library_keys");
    expect(sealed.rows).toHaveLength(1);
    expect(JSON.stringify(sealed.rows)).not.toMatch(/ak-db|sk-db|pp-db/);
    await pool.end();
    await statePool.end();
  });
});
