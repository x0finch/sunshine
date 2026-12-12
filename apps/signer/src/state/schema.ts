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
  uniqueIndex,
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
     * The last limit change read from the item store and settled (#72); a raise still in its
     * hold keeps it before that raise, so a restart holds the raise again.
     */
    limitPos: bigint("limit_pos", { mode: "number" }).notNull().default(0),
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

/** Strategies a human put live (key as hex) or took off (null key); over the deploy config. */
export const registry = pgTable("registry", {
  strategy: text("strategy").primaryKey(),
  publicKey: text("public_key"),
  subaccount: text("subaccount"),
  /** The registration's own limits, tightening the deploy rules; null for none. */
  limits: jsonb("limits"),
  /** The approved manifest of a version 2 registration; null for version 1. */
  manifest: jsonb("manifest"),
  /** The environment its enable chose (demo or live); null for one enabled before 2026-12-12. */
  env: text("env"),
});

// A limit a human set below the approved manifest's value, or back up to it, by a limit change
// (contracts/schemas/limit_change.schema.json, #72): one row per strategy and limit. It belongs
// to the live version its manifest hash names; a new enable or a disable drops the strategy's
// rows, and a row for another version is never applied. Without a row the manifest's value is
// in force. After this database is lost, the lowerings are read again from the item store.
export const tunedLimits = pgTable(
  "tuned_limits",
  {
    strategy: text("strategy").notNull(),
    limit: text("limit").notNull(),
    manifest: char("manifest", { length: 64 }).notNull(),
    value: text("value").notNull(),
    /** console: an unsigned lowering; passkey: a passkey-signed change. */
    setBy: text("set_by").notNull(),
    /** The limit change that set it. */
    request: char("request", { length: 64 }).notNull(),
    setAt: timestamp("set_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.strategy, t.limit] }),
    check("tuned_limits_set_by", sql`${t.setBy} IN ('console', 'passkey')`),
  ],
);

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

// Trade keys at rest: AES-256-GCM under SIGNER_MASTER_KEY, which never enters the database.
export const vaultKeys = pgTable("vault_keys", {
  subaccount: text("subaccount").primaryKey(),
  iv: text("iv").notNull(),
  ct: text("ct").notNull(),
  fingerprint: text("fingerprint").notNull(),
  request: char("request", { length: 64 }).notNull(),
  storedAt: timestamp("stored_at", { withTimezone: true }).notNull(),
});

// Key request ids already used, until they expire: a replayed request could restore an old key.
export const vaultUsed = pgTable("vault_used", {
  request: char("request", { length: 64 }).primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// The key library's trade keys, by key id (contracts/README.md, "Key library"). Sealed like
// `vault_keys`, with `library/<key id>` as associated data; kept apart from it because every
// `vault_keys` row is put in use for its slot at start, and a library key is used by nothing
// until a binding names it. A removed key keeps its row without the sealed key, so what the
// signer reports about it survives a restart. A key the venue refused on a re-check keeps its
// sealed copy but is used by nothing until a new add or binding.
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

// Which library key fills each trade slot, by a human's passkey-signed binding
// (contracts/schemas/key_binding.schema.json). A binding that ended keeps its row: a slot that
// was ever bound never falls back to a key stored by key request version 2. One key fills one
// slot while bound.
export const bindings = pgTable(
  "bindings",
  {
    strategy: text("strategy").notNull(),
    slot: text("slot").notNull(),
    keyId: char("key_id", { length: 64 }).notNull(),
    /** The binding's id: its receipts, and the unbind's, name it. */
    request: char("request", { length: 64 }).notNull(),
    boundAt: timestamp("bound_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** Why it ended: the unbind receipt's detail. */
    ended: text("ended"),
    /**
     * The key this binding replaced while orders it placed were at the venue (a dead key's
     * swap), until the slot has none: an "absent" for them from this key alone does not count.
     */
    besideKey: char("beside_key", { length: 64 }),
  },
  (t) => [
    primaryKey({ columns: [t.strategy, t.slot] }),
    check("bindings_ended", sql`(${t.endedAt} IS NULL) = (${t.ended} IS NULL)`),
    uniqueIndex("bindings_one_slot_per_key")
      .on(t.keyId)
      .where(sql`${t.endedAt} IS NULL`),
  ],
);

// Every binding this signer applied, by id, kept after a newer binding replaces it in its slot:
// a late row of an older binding is then recognised as applied, not refused.
export const appliedBindings = pgTable("applied_bindings", {
  request: char("request", { length: 64 }).primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
});
