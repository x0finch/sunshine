// The item store: its own database, written only by appending. The engine adds items and
// approvals; the signing machine adds receipts. Grants and the append-only triggers are in
// the custom migration drizzle/0001_roles.sql.
import {
  bigint,
  bigserial,
  char,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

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
  },
  (t) => [index("items_strategy_nonce").on(t.strategy, t.nonce)],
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
