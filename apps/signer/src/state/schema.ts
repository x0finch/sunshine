// The signer's own database: everything it must not trust the item store for. Only the
// signer's role reaches it (drizzle-signer/0001_roles.sql); the item store's roles get no grant.
import {
  bigint,
  char,
  check,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// One row. Its absence means the database is new: the signer then imports the old files or,
// with receipts already in the item store, knows it lost its state and only tightens.
export const meta = pgTable(
  "meta",
  {
    id: smallint("id").primaryKey().default(1),
    /** The last receipt this signer wrote; a chain that ends before it lost its tail. */
    headSeq: bigint("head_seq", { mode: "number" }),
    headId: char("head_id", { length: 64 }),
    /** Set when the signer may only reduce risk; cleared only by a human. */
    tightenOnly: text("tighten_only"),
    /** The last registration read from the item store; each is acted on once. */
    registrationPos: bigint("registration_pos", { mode: "number" }).notNull().default(0),
    /**
     * Set by the one-time import of state.json: the items it listed as waiting or being
     * placed. The next start rebuilds the item rows from the receipts once, then clears it.
     */
    rebuild: jsonb("rebuild"),
  },
  (t) => [check("meta_one_row", sql`${t.id} = 1`)],
);

/** The next nonce each strategy may use. */
export const nonces = pgTable("nonces", {
  strategy: text("strategy").primaryKey(),
  next: bigint("next", { mode: "number" }).notNull(),
});

/**
 * Every request id a strategy's items have used, and the item that used it. The item store has
 * a unique index for the same; the signer does not rely on it.
 */
export const requestIds = pgTable(
  "request_ids",
  {
    strategy: text("strategy").notNull(),
    requestId: text("request_id").notNull(),
    item: char("item", { length: 64 }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.strategy, t.requestId] })],
);

/**
 * Strategies a human put live (item key as hex) or took off (null item key). A row keeps the
 * trade key its last enable named after a disable: the orders it placed are still queried and
 * canceled with it.
 */
export const registry = pgTable("registry", {
  strategy: text("strategy").primaryKey(),
  publicKey: text("public_key"),
  /** The approved manifest of its last enable. */
  manifest: jsonb("manifest"),
  /** The environment its enable chose (demo or live). */
  env: text("env"),
  /** The library key id of its trade key, from its last enable; null for one enabled before. */
  tradeKey: char("trade_key", { length: 64 }),
  /** The venue uid of the subaccount its keys belong to, as its enable named it. */
  uid: text("uid"),
});

// The signer's own copy of every record read from the item store's items table, stored on
// arrival before any check, and the state of its order machine. The signer acts only on this
// copy. Keyed by its position in the item store: a record without a usable id is kept too.
export const items = pgTable("items", {
  pos: bigint("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }),
  record: jsonb("record").notNull(),
  state: jsonb("state").notNull(),
  context: jsonb("context").notNull(),
  /** The order this item puts at the venue, as placed: a reprice's size shrinks to what is left. */
  order: jsonb("order"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Receipts sealed in the same transaction as the state change they belong to, not yet known
// to be in the item store. Appended there right after the commit, and again at start.
export const outbox = pgTable("outbox", {
  seq: bigint("seq", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull(),
  body: jsonb("body").notNull(),
  signature: text("signature").notNull(),
});

// Passkey-signed request ids already used (library keys, resumes), until they expire: a replayed
// request could restore an old key.
export const vaultUsed = pgTable("vault_used", {
  request: char("request", { length: 64 }).primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// The key library's trade keys, by key id (contracts/README.md, "Key library"): AES-256-GCM
// under SIGNER_MASTER_KEY, with `library/<key id>` as associated data. A library key is used by
// nothing until an enable names it. A removed key keeps its row without the sealed key, so what
// the signer reports about it survives a restart. A key the venue refused on a re-check keeps
// its sealed copy, only to query and cancel what it placed, until a new add.
export const libraryKeys = pgTable(
  "library_keys",
  {
    keyId: char("key_id", { length: 64 }).primaryKey(),
    state: text("state").notNull(),
    iv: text("iv"),
    ct: text("ct"),
    /** The add that stored it, or the remove that took it out. */
    request: char("request", { length: 64 }).notNull(),
    /** What OKX last reported for the key (library_status.schema.json `reported`). */
    reported: jsonb("reported").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
    /** Why the venue refused it, or what the last re-check could not tell; null otherwise. */
    reason: text("reason"),
  },
  (t) => [
    check("library_keys_state", sql`${t.state} IN ('stored', 'venue_refused', 'removed')`),
    check(
      "library_keys_sealed",
      sql`(${t.state} <> 'removed') = (${t.iv} IS NOT NULL AND ${t.ct} IS NOT NULL) AND (${t.iv} IS NULL) = (${t.ct} IS NULL)`,
    ),
    check("library_keys_reason", sql`${t.state} <> 'venue_refused' OR ${t.reason} IS NOT NULL`),
  ],
);
