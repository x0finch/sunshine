// The item store: its own database, written only by appending. The engine adds items, the
// console adds approvals, registrations, key requests and order requests, and the signing
// machine adds receipts. Grants and the append-only triggers are in the custom migrations
// (drizzle/0001_roles.sql and those after it).
import {
  bigint,
  boolean,
  bigserial,
  char,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const items = pgTable(
  "items",
  {
    // Arrival order; the hash id says nothing about when an item came in.
    pos: bigserial("pos", { mode: "number" }).primaryKey(),
    id: char("id", { length: 64 }).notNull().unique(),
    strategy: text("strategy").notNull(),
    nonce: bigint("nonce", { mode: "number" }).notNull(),
    body: jsonb("body").notNull(),
    signature: text("signature").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    // Read from the body by the database, so no writer can state one the body does not carry.
    // Null for a version 1 item, which has none.
    requestId: text("request_id").generatedAlwaysAs(sql`(body ->> 'request_id')`),
  },
  (t) => [
    index("items_strategy_nonce").on(t.strategy, t.nonce),
    // A request becomes one item at most; the signer checks the same from its own state.
    uniqueIndex("items_strategy_request_id")
      .on(t.strategy, t.requestId)
      .where(sql`${t.requestId} IS NOT NULL`),
  ],
);

// A human's passkey assertion over an item's id. The signer verifies it itself.
export const approvals = pgTable(
  "approvals",
  {
    pos: bigserial("pos", { mode: "number" }).primaryKey(),
    item: char("item", { length: 64 }).notNull(),
    credentialId: text("credential_id").notNull(),
    authenticatorData: text("authenticator_data").notNull(),
    clientDataJson: text("client_data_json").notNull(),
    signature: text("signature").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("approvals_item").on(t.item)],
);

export const receipts = pgTable("receipts", {
  seq: bigint("seq", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull().unique(),
  body: jsonb("body").notNull(),
  signature: text("signature").notNull(),
  writtenAt: timestamp("written_at", { withTimezone: true }).notNull().defaultNow(),
});

// A human's encrypted exchange keys, one row per recipient, and key library adds and removes
// (`role` = 'library'). The engine may only insert; each
// recipient reads and deletes its own rows (row-level security in 0003_key_requests_roles.sql).
export const keyRequests = pgTable("key_requests", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull(),
  recipient: text("recipient").notNull(),
  role: text("role").notNull(),
  body: jsonb("body").notNull(),
  // Null only for a key library remove, which carries none (drizzle/0014_library_status.sql).
  envelope: jsonb("envelope"),
  credentialId: text("credential_id").notNull(),
  authenticatorData: text("authenticator_data").notNull(),
  clientDataJson: text("client_data_json").notNull(),
  signature: text("signature").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
});

// A human's passkey-approved decision to put a strategy live or take it off. The signer and
// the supervisor each verify the passkey themselves; the row alone makes neither act.
export const registrations = pgTable("registrations", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull().unique(),
  strategy: text("strategy").notNull(),
  body: jsonb("body").notNull(),
  credentialId: text("credential_id").notNull(),
  authenticatorData: text("authenticator_data").notNull(),
  clientDataJson: text("client_data_json").notNull(),
  signature: text("signature").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A human's passkey-approved resume (contracts/schemas/resume.schema.json): the console appends
 * one, the supervisor reads those for the engine and the signer those for itself.
 */
export const resumes = pgTable("resumes", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull().unique(),
  target: text("target").notNull(),
  body: jsonb("body").notNull(),
  credentialId: text("credential_id").notNull(),
  authenticatorData: text("authenticator_data").notNull(),
  clientDataJson: text("client_data_json").notNull(),
  signature: text("signature").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A human's passkey-signed request to close one strategy's positions now
 * (close_request.schema.json), as the console stores it (#72). The signer verifies the passkey
 * itself and holds it; once in effect it places that strategy's closes that name it.
 */
export const closeRequests = pgTable("close_requests", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull().unique(),
  strategy: text("strategy").notNull(),
  body: jsonb("body").notNull(),
  credentialId: text("credential_id").notNull(),
  authenticatorData: text("authenticator_data").notNull(),
  clientDataJson: text("client_data_json").notNull(),
  signature: text("signature").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A human's passkey-signed request to pause or resume one strategy's new positions
 * (pause_request.schema.json), as the console stores it (#72). Only the supervisor reads it: it
 * verifies the passkey itself, holds it, and writes strategy_pause in the main database.
 */
export const pauseRequests = pgTable("pause_requests", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull().unique(),
  strategy: text("strategy").notNull(),
  body: jsonb("body").notNull(),
  credentialId: text("credential_id").notNull(),
  authenticatorData: text("authenticator_data").notNull(),
  clientDataJson: text("client_data_json").notNull(),
  signature: text("signature").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A human's undo of a request still in its hold (#72): no signature, recorded. The console
 * appends one from its undo button and the signer one from its Telegram button; the signer and
 * the supervisor each drop the request from their hold when they see it. One row per request.
 */
export const requestUndos = pgTable("request_undos", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  request: char("request", { length: 64 }).notNull().unique(),
  undoneBy: text("undone_by").notNull(),
  undoneAt: timestamp("undone_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * What became of each passkey-signed request (#72), for the console's run page to show: the
 * signer and the supervisor each append the outcome of a request they held, once each.
 * Display only: nothing reads it to decide anything. `reason` says why it was refused.
 */
export const requestOutcomes = pgTable(
  "request_outcomes",
  {
    pos: bigserial("pos", { mode: "number" }).primaryKey(),
    request: char("request", { length: 64 }).notNull(),
    strategy: text("strategy").notNull(),
    writer: text("writer").notNull(),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("request_outcomes_request_writer").on(t.request, t.writer)],
);

/**
 * A human's change to one limit of one live strategy (limit_change.schema.json, #72). The
 * console appends it; only the signer reads it. A change that lowers the limit in force comes
 * without a passkey assertion and applies at once; a raise carries one, and the signer verifies
 * it and holds it with undo. The signer refuses an unsigned change that would raise.
 */
export const limitChanges = pgTable(
  "limit_changes",
  {
    pos: bigserial("pos", { mode: "number" }).primaryKey(),
    id: char("id", { length: 64 }).notNull().unique(),
    strategy: text("strategy").notNull(),
    body: jsonb("body").notNull(),
    credentialId: text("credential_id"),
    authenticatorData: text("authenticator_data"),
    clientDataJson: text("client_data_json"),
    signature: text("signature"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "limit_changes_shape",
      sql`${t.body}->>'type' = 'limit_change' AND ${t.strategy} = ${t.body}->>'strategy' AND num_nulls(${t.credentialId}, ${t.authenticatorData}, ${t.clientDataJson}, ${t.signature}) IN (0, 4)`,
    ),
  ],
);

/**
 * The value in force of each tunable limit of each live strategy, as the signer reports it
 * (#72): written by the signer only, at start and on every change, and read by the console,
 * which shows it and never works it out itself. `manifest` names the live version it belongs
 * to; `request` the change that set it and `set_at` when, both null while the manifest's own
 * value is in force.
 */
export const limitsInForce = pgTable(
  "limits_in_force",
  {
    strategy: text("strategy").notNull(),
    limit: text("limit").notNull(),
    manifest: char("manifest", { length: 64 }).notNull(),
    value: text("value").notNull(),
    setBy: text("set_by").notNull(),
    request: char("request", { length: 64 }),
    setAt: timestamp("set_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.strategy, t.limit] }),
    check(
      "limits_in_force_shape",
      sql`${t.limit} IN ('max_size', 'price_band', 'max_orders_per_day', 'max_open_contracts', 'max_notional') AND ${t.setBy} IN ('manifest', 'console', 'passkey') AND (${t.setBy} = 'manifest') = (${t.request} IS NULL) AND (${t.setBy} = 'manifest') = (${t.setAt} IS NULL)`,
    ),
  ],
);

/**
 * Whether the signer is in tighten-only, and why: written by the signer for the console to know
 * what to offer. The signer never reads it back.
 */
export const signerStatus = pgTable("signer_status", {
  one: boolean("one").primaryKey().default(true),
  state: text("state").notNull(),
  reason: text("reason").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Which approval passkey the signer was deployed with (its credential id, or null when none
 * is set): written by the signer at start, for the console to show. Display only: it is not
 * the passkey the signer verifies against, which comes from its deploy config.
 */
export const signerPasskey = pgTable("signer_passkey", {
  one: boolean("one").primaryKey().default(true),
  credentialId: text("credential_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * What the signer reports about each key of the key library it was sent
 * (contracts/schemas/library_status.schema.json), one row per key id: written by the signer
 * only, read by the console, which shows it and trusts nothing in it. The venue's labels are
 * null when the venue was never asked or did not answer. No column holds anything a key can be
 * rebuilt from. The supervisor reports its read-only keys in the main database.
 */
export const libraryStatus = pgTable(
  "library_status",
  {
    keyId: char("key_id", { length: 64 }).primaryKey(),
    holder: text("holder").notNull(),
    venue: text("venue").notNull(),
    state: text("state").notNull(),
    reason: text("reason"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
    request: char("request", { length: 64 }).notNull(),
    uid: text("uid"),
    isMain: boolean("is_main"),
    perm: text("perm").array(),
    ip: text("ip").array(),
    okxLabel: text("okx_label"),
    acctType: text("acct_type"),
    // The environment whose endpoint answered; null for a row written before 2026-12-12.
    env: text("env"),
    boundStrategy: text("bound_strategy"),
    boundSlot: text("bound_slot"),
  },
  (t) => [
    check("library_status_holder", sql`${t.holder} = 'signer' AND ${t.venue} = 'okx'`),
    check(
      "library_status_state",
      sql`${t.state} IN ('stored', 'refused', 'venue_refused', 'removed')`,
    ),
    check(
      "library_status_reported",
      sql`num_nulls(${t.uid}, ${t.isMain}, ${t.perm}, ${t.ip}, ${t.okxLabel}, ${t.acctType}) IN (0, 6)`,
    ),
    check("library_status_env", sql`${t.env} IS NULL OR ${t.env} IN ('demo', 'live')`),
    check(
      "library_status_stored",
      sql`${t.state} <> 'stored' OR ${t.isMain} IS NOT DISTINCT FROM false`,
    ),
    check(
      "library_status_reason",
      sql`${t.state} NOT IN ('refused', 'venue_refused') OR ${t.reason} IS NOT NULL`,
    ),
    check(
      "library_status_bound",
      sql`num_nulls(${t.boundStrategy}, ${t.boundSlot}) IN (0, 2) AND (${t.state} NOT IN ('refused', 'removed') OR ${t.boundStrategy} IS NULL)`,
    ),
  ],
);

/**
 * A remote strategy's order in its first state: the console writes the agent's request, and
 * the strategy's host takes it up. The host either writes the signed item (same strategy and
 * request id) or sets `outcome` once: `refused` with the gate's reason, or `expired` when it
 * was not taken up within `order_request_ttl()`. The database refuses an item for a request
 * that has an outcome or is older than that, so a request is never placed late
 * (drizzle/0009_order_requests_roles.sql).
 */
export const orderRequests = pgTable(
  "order_requests",
  {
    pos: bigserial("pos", { mode: "number" }).primaryKey(),
    strategy: text("strategy").notNull(),
    requestId: text("request_id").notNull(),
    // The console's identity of the agent that sent it; never a value the agent wrote.
    agent: text("agent").notNull(),
    body: jsonb("body").notNull(),
    // The database's clock, never the writer's: the console may not insert this column.
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    outcome: text("outcome"),
    detail: text("detail"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("order_requests_strategy_request_id").on(t.strategy, t.requestId),
    index("order_requests_waiting")
      .on(t.strategy, t.pos)
      .where(sql`${t.outcome} IS NULL`),
    check("order_requests_outcome", sql`${t.outcome} IN ('refused', 'expired')`),
    check("order_requests_request_id", sql`${t.requestId} ~ '^[A-Za-z0-9_-]{8,64}$'`),
  ],
);
