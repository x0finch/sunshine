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
  text,
  timestamp,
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

// A human's encrypted exchange keys, one row per recipient. The engine may only insert; each
// recipient reads and deletes its own rows (row-level security in 0003_key_requests_roles.sql).
export const keyRequests = pgTable("key_requests", {
  pos: bigserial("pos", { mode: "number" }).primaryKey(),
  id: char("id", { length: 64 }).notNull(),
  recipient: text("recipient").notNull(),
  role: text("role").notNull(),
  body: jsonb("body").notNull(),
  envelope: jsonb("envelope").notNull(),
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
