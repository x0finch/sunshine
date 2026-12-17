// Better Auth's tables, agent identities and the MCP audit log, in the web's own schema of
// the main database.
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const web = pgSchema("web");

export const user = web.table("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const session = web.table("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = web.table("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verification = web.table("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * An outside agent as the engine knows it: `id` is what the console sends as `x-agent-id`,
 * so it outlives any one token. A token expires or is replaced; the identity keeps its
 * strategies until a human revokes it, and its name is never given to another.
 */
export const agent = web.table("agent", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  // What its tokens carry; kept here so a new token can follow one that has expired.
  scopes: jsonb("scopes").$type<string[]>().notNull(),
  tokenDays: integer("token_days").notNull(),
  createdBy: text("created_by")
    .notNull()
    .references(() => user.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedBy: text("revoked_by").references(() => user.id),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

// The API key plugin's table: an agent's bearer tokens, stored only as hashes. `metadata`
// names the agent a token belongs to and `permissions` holds its scopes.
export const apikey = web.table(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"),
    referenceId: text("reference_id").notNull(),
    prefix: text("prefix"),
    key: text("key").notNull(),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: timestamp("last_refill_at", { withTimezone: true }),
    enabled: boolean("enabled").default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").default(true),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: timestamp("last_request", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (t) => [
    index("apikey_key_idx").on(t.key),
    index("apikey_reference_id_idx").on(t.referenceId),
    index("apikey_config_id_idx").on(t.configId),
  ],
);

/**
 * One row per MCP request of an authenticated agent. Append-only: a trigger added by hand
 * to the migration refuses UPDATE, DELETE and TRUNCATE. `agent` and `token` are plain text,
 * not references, so a row outlives the token it names.
 */
export const mcpAudit = web.table(
  "mcp_audit",
  {
    pos: bigserial("pos", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    agent: text("agent").notNull(),
    token: text("token").notNull(),
    method: text("method").notNull(),
    tool: text("tool"),
    summary: jsonb("summary").notNull(),
    status: text("status").notNull(),
    detail: text("detail"),
  },
  (t) => [index("mcp_audit_agent_idx").on(t.agent, t.pos)],
);

/**
 * What the signed-in human refused on the approvals page: an order (`item`, the item's id) or
 * a strategy version (`manifest`, its hash). One per thing, never changed or removed (a trigger
 * added by hand to the migration). A rejection only takes something off the human's list and
 * out of the console's reach; no holder reads it, so it can never make anything trade.
 */
export const rejection = web.table(
  "rejection",
  {
    kind: text("kind", { enum: ["item", "manifest"] }).notNull(),
    target: text("target").notNull(),
    reason: text("reason"),
    rejectedBy: text("rejected_by")
      .notNull()
      .references(() => user.id),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.target] }),
    check("rejection_kind", sql`${t.kind} IN ('item', 'manifest')`),
    check("rejection_target", sql`${t.target} ~ '^[0-9a-f]{64}$'`),
    check("rejection_reason", sql`char_length(${t.reason}) BETWEEN 1 AND 500`),
  ],
);

/**
 * The passkey plugin's table: the one passkey the human signs in with. The first is registered
 * without a session and no other ever can be (`passkey_only_one`, drizzle/0003_passkey.sql).
 */
export const passkey = web.table(
  "passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    aaguid: text("aaguid"),
  },
  (t) => [
    index("passkey_user_id_idx").on(t.userId),
    index("passkey_credential_id_idx").on(t.credentialID),
  ],
);

/**
 * A key added to the library here, with the holder it was sealed to, the add's id and the name
 * the human gave it, if any (else the page shows its note at OKX, then its fingerprint). Only a
 * label on this console's own pages: no holder reads it, and the key itself never reaches this
 * server. A later add of the same key, or a rename from its row, renames it; a rename of a key
 * added elsewhere has no add's id.
 */
export const libraryKeyName = web.table(
  "library_key_name",
  {
    keyId: text("key_id").primaryKey(),
    name: text("name"),
    recipient: text("recipient", { enum: ["signer", "supervisor"] }).notNull(),
    request: text("request"),
    namedBy: text("named_by")
      .notNull()
      .references(() => user.id),
    namedAt: timestamp("named_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("library_key_name_key_id", sql`${t.keyId} ~ '^[0-9a-f]{64}$'`),
    check("library_key_name_request", sql`${t.request} ~ '^[0-9a-f]{64}$'`),
    check("library_key_name_recipient", sql`${t.recipient} IN ('signer', 'supervisor')`),
    check("library_key_name_name", sql`char_length(${t.name}) BETWEEN 1 AND 64`),
  ],
);

/**
 * The name the human gave an OKX sub-account on the key library page, by its uid. OKX tells a
 * sub-account's own key its uid but not its name, so the name is only this console's label.
 */
export const subaccountName = web.table(
  "subaccount_name",
  {
    uid: text("uid").primaryKey(),
    name: text("name").notNull(),
    namedBy: text("named_by")
      .notNull()
      .references(() => user.id),
    namedAt: timestamp("named_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("subaccount_name_uid", sql`${t.uid} ~ '^[0-9]{1,32}$'`),
    check("subaccount_name_name", sql`char_length(${t.name}) BETWEEN 1 AND 64`),
  ],
);

/**
 * A dashboard card an agent proposed over MCP (contracts/schemas/card.schema.json). It is drawn
 * only once a human chose to show it (`shown_at`) and until they removed it (`removed_at`); the
 * agent that proposed it cannot change one that is shown.
 */
export const dashboardCard = web.table(
  "dashboard_card",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(),
    card: jsonb("card").notNull(),
    submittedBy: text("submitted_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    shownAt: timestamp("shown_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    index("dashboard_card_submitted_by_idx").on(t.submittedBy),
    check(
      "dashboard_card_card",
      sql`${t.card} ->> 'type' = 'dashboard_card' AND ${t.card} ->> 'id' = ${t.id} AND ${t.card} ->> 'source' = ${t.source}`,
    ),
  ],
);

/**
 * Where a human put the dashboard's cards, one layout for each breakpoint they arranged
 * (lib/dashboard-layout.ts): for each card its key, cell and size. A view preference of that
 * human alone; it moves nothing.
 */
export const dashboardLayout = web.table(
  "dashboard_layout",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    breakpoint: text("breakpoint").notNull(),
    items: jsonb("items").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.breakpoint] }),
    check("dashboard_layout_breakpoint", sql`${t.breakpoint} IN ('lg', 'md')`),
    check("dashboard_layout_items", sql`jsonb_typeof(${t.items}) = 'array'`),
  ],
);
