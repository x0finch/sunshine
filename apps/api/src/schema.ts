// The frontend's tables, as its queries know them. They are made by the files in ../migrations, which
// wrangler applies; a test holds this to what those leave behind (schema.test.ts). What SQLite keeps
// besides and this cannot say is there too: tables without a rowid, the check on a user's role, and
// that a version never changes.
//
// JSON is kept as text and read where it is needed: a version's files are hundreds of kilobytes, and
// a request has ten milliseconds.
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const users = sqliteTable(
  "users",
  {
    id: text().primaryKey(),
    role: text({ enum: ["owner", "viewer"] }).notNull(),
    name: text().notNull(),
    state: text().notNull(),
    inviteHash: text().unique(),
    deadline: text(),
    createdAt: text().notNull(),
  },
  (t) => [
    uniqueIndex("one_owner")
      .on(t.role)
      .where(sql`role = 'owner'`),
  ],
);

export const passkeys = sqliteTable("passkeys", {
  id: text().primaryKey(),
  userId: text()
    .notNull()
    .references(() => users.id),
  publicKey: text().notNull(),
  spki: text().notNull(),
  createdAt: text().notNull(),
});

export const sessions = sqliteTable("sessions", {
  hash: text().primaryKey(),
  userId: text()
    .notNull()
    .references(() => users.id),
  expiresAt: text().notNull(),
});

export const challenges = sqliteTable("challenges", {
  challenge: text().primaryKey(),
  purpose: text().notNull(),
  expiresAt: text().notNull(),
});

export const agents = sqliteTable("agents", {
  id: text().primaryKey(),
  name: text().notNull(),
  state: text().notNull(),
  credentialHash: text().notNull().unique(),
  deadline: text().notNull(),
  createdAt: text().notNull(),
});

export const requests = sqliteTable(
  "requests",
  {
    id: text().primaryKey(),
    kind: text().notNull(),
    target: text().notNull(),
    /** JSON: the request as the owner made it. */
    request: text().notNull(),
    /** JSON, where a passkey stands for it. */
    assertion: text(),
    /** JSON, where it carries what only the engine may read. */
    sealed: text(),
    state: text().notNull(),
    answer: text().notNull().default(""),
    deadline: text().notNull(),
    createdAt: text().notNull(),
  },
  (t) => [index("requests_state").on(t.state, t.deadline)],
);

/** The trade keys, locked by the owner's passkey: nothing here can open one. */
export const lockedKeys = sqliteTable("locked_keys", {
  id: text().primaryKey(),
  credential: text().notNull(),
  iv: text().notNull(),
  data: text().notNull(),
});

export const engineLink = sqliteTable("engineLink", {
  id: text().primaryKey(),
  state: text().notNull(),
  lastSeen: text().notNull(),
});

export const engineLine = sqliteTable("engineLine", {
  id: text().primaryKey(),
  state: text().notNull(),
});

/** What the engine says of its own: orders, strategies, keys and itself, the latest of each. */
export const records = sqliteTable(
  "records",
  {
    kind: text().notNull(),
    id: text().notNull(),
    rev: integer().notNull(),
    strategy: text(),
    state: text(),
    at: text(),
    /** JSON: the record. */
    data: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.id] }),
    index("records_state").on(t.kind, t.state),
    index("records_at").on(t.kind, t.at),
    index("records_strategy").on(t.kind, t.strategy, t.at),
  ],
);

export const transitions = sqliteTable(
  "transitions",
  {
    machine: text().notNull(),
    id: text().notNull(),
    seq: integer().notNull(),
    event: text().notNull(),
    fromState: text().notNull(),
    toState: text().notNull(),
    at: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.machine, t.id, t.seq] })],
);

export const metrics = sqliteTable(
  "metrics",
  {
    strategy: text().notNull(),
    name: text().notNull(),
    at: text().notNull(),
    value: real().notNull(),
  },
  (t) => [primaryKey({ columns: [t.strategy, t.name, t.at] })],
);

export const logs = sqliteTable(
  "logs",
  {
    rev: integer().primaryKey(),
    strategy: text().notNull(),
    version: text().notNull(),
    at: text().notNull(),
    level: text().notNull(),
    text: text().notNull(),
  },
  (t) => [index("logs_strategy").on(t.strategy, t.rev)],
);

export const versions = sqliteTable(
  "versions",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    id: text().notNull().unique(),
    package: text().notNull(),
    type: text().notNull(),
    n: integer().notNull(),
    hash: text().notNull(),
    author: text().notNull(),
    base: text().notNull(),
    note: text().notNull(),
    /** JSON: its files by name, written once and never read whole where a part will do. */
    files: text().notNull(),
    createdAt: text().notNull(),
    state: text().notNull(),
    blocked: text().notNull().default(""),
    /** JSON: the names of what was left out. */
    dropped: text().notNull().default("[]"),
    result: real(),
    rev: integer().notNull().default(0),
    display: integer({ mode: "boolean" }).notNull().default(false),
    release: integer(),
    /** For a draft: the version it would be, and which draft of that one it is. */
    draftOf: integer(),
    draftNth: integer(),
  },
  (t) => [
    unique().on(t.package, t.n),
    unique().on(t.package, t.hash),
    index("versions_state").on(t.state),
  ],
);

export const notices = sqliteTable(
  "notices",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    id: text().notNull().unique(),
    topic: text().notNull(),
    asks: integer({ mode: "boolean" }).notNull(),
    /** From before messages had parts; see messages.ts. */
    text: text().notNull(),
    about: text(),
    state: text().notNull(),
    at: text().notNull(),
    due: text().notNull(),
    count: integer().notNull().default(1),
    tries: integer().notNull().default(0),
    /** JSON: the message. */
    message: text(),
  },
  (t) => [index("notices_due").on(t.state, t.due), index("notices_at").on(t.at)],
);

export const phones = sqliteTable(
  "phones",
  {
    id: text().primaryKey(),
    hash: text().notNull(),
    endpoint: text().notNull(),
    p256dh: text().notNull(),
    auth: text().notNull(),
    publicKey: text().notNull(),
    privateKey: text().notNull(),
    state: text().notNull(),
    createdAt: text().notNull(),
  },
  (t) => [
    uniqueIndex("phones_on")
      .on(t.hash)
      .where(sql`state = 'on'`),
  ],
);

export const pushes = sqliteTable(
  "pushes",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    id: text().notNull().unique(),
    notice: text().notNull(),
    phone: text().notNull(),
    state: text().notNull(),
    due: text().notNull(),
    tries: integer().notNull().default(0),
  },
  (t) => [index("pushes_due").on(t.state, t.due)],
);
