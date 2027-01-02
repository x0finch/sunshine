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

const time = () => integer({ mode: "timestamp_ms" });
const flag = () => integer({ mode: "boolean" });

// Better Auth's own, by the names it asks for them: who somebody is, is its to say (auth.ts). Its
// times are numbers, milliseconds; the frontend's own are text.

/** The owner, who looks on, and the engine. Nobody has an address: it is made of the id. */
export const user = sqliteTable(
  "user",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    email: text().notNull().unique(),
    emailVerified: flag().notNull().default(false),
    image: text(),
    createdAt: time().notNull(),
    updatedAt: time().notNull(),
    role: text({ enum: ["owner", "viewer", "engine"] }).notNull(),
    /** How one who looks on stands: the machine `viewer`. */
    state: text().notNull(),
    inviteHash: text().unique(),
    deadline: text(),
  },
  (t) => [
    uniqueIndex("user_one_owner")
      .on(t.role)
      .where(sql`role = 'owner'`),
  ],
);

export const session = sqliteTable(
  "session",
  {
    id: text().primaryKey(),
    expiresAt: time().notNull(),
    token: text().notNull().unique(),
    createdAt: time().notNull(),
    updatedAt: time().notNull(),
    ipAddress: text(),
    userAgent: text(),
    userId: text()
      .notNull()
      .references(() => user.id),
  },
  (t) => [index("session_user").on(t.userId)],
);

/** For ways of signing in that nobody has here. */
export const account = sqliteTable("account", {
  id: text().primaryKey(),
  accountId: text().notNull(),
  providerId: text().notNull(),
  userId: text()
    .notNull()
    .references(() => user.id),
  accessToken: text(),
  refreshToken: text(),
  idToken: text(),
  accessTokenExpiresAt: time(),
  refreshTokenExpiresAt: time(),
  scope: text(),
  password: text(),
  createdAt: time().notNull(),
  updatedAt: time().notNull(),
});

/** What is asked of a passkey and waits for its answer. */
export const verification = sqliteTable(
  "verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: time().notNull(),
    createdAt: time().notNull(),
    updatedAt: time().notNull(),
  },
  (t) => [index("verification_identifier").on(t.identifier)],
);

export const passkey = sqliteTable(
  "passkey",
  {
    /** Of Better Auth's making; the credential's own name for one from before it. */
    id: text().primaryKey(),
    name: text(),
    /** The key as the authenticator gave it, in base64. */
    publicKey: text().notNull(),
    userId: text()
      .notNull()
      .references(() => user.id),
    /** What the frontend's own tables and the engine know a passkey by. */
    credentialID: text().notNull().unique(),
    counter: integer().notNull(),
    deviceType: text().notNull(),
    backedUp: flag().notNull(),
    transports: text(),
    createdAt: time(),
    aaguid: text(),
  },
  (t) => [index("passkey_user").on(t.userId)],
);

/** The credentials of agents and of the engine, of each its hash. */
export const apikey = sqliteTable(
  "apikey",
  {
    id: text().primaryKey(),
    configId: text().notNull().default("default"),
    name: text(),
    start: text(),
    prefix: text(),
    key: text().notNull(),
    /** Whose it is: an agent's id, or `engine`. */
    referenceId: text().notNull(),
    refillInterval: integer(),
    refillAmount: integer(),
    lastRefillAt: time(),
    enabled: flag().notNull().default(true),
    rateLimitEnabled: flag().notNull().default(false),
    rateLimitTimeWindow: integer(),
    rateLimitMax: integer(),
    requestCount: integer().notNull().default(0),
    remaining: integer(),
    lastRequest: time(),
    expiresAt: time(),
    createdAt: time().notNull(),
    updatedAt: time().notNull(),
    permissions: text(),
    metadata: text(),
  },
  (t) => [index("apikey_key").on(t.key), index("apikey_reference").on(t.referenceId)],
);

export const agents = sqliteTable("agents", {
  id: text().primaryKey(),
  name: text().notNull(),
  state: text().notNull(),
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
    /** To which engine it was handed, by the number that engine was given; null while to none. */
    handedTo: integer(),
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

/** What the engine keeps: every thing that has a state, as it stands now (0012_engine.sql). */
export const engineThings = sqliteTable(
  "engineThings",
  {
    machine: text().notNull(),
    id: text().notNull(),
    state: text().notNull(),
    /** JSON. */
    data: text().notNull(),
    rev: integer().notNull(),
    /** How many lines of its history there are. */
    steps: integer().notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.machine, t.id] })],
);

/** Which engine is the one, by the number each is given when it starts. */
export const engineGeneration = sqliteTable("engineGeneration", {
  id: text().primaryKey(),
  generation: integer().notNull(),
  /** When what an engine kept on its own disk came over, while there was one to bring; read no more. */
  importedAt: text(),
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

/** A figure whose course a strategy keeps, a minute to a row: every point said in it, as
 * `[[at, value], …]`, for a week (0013_point_minutes.sql). */
export const pointMinutes = sqliteTable(
  "pointMinutes",
  {
    strategy: text().notNull(),
    name: text().notNull(),
    minute: text().notNull(),
    points: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.strategy, t.name, t.minute] }),
    index("pointMinutesByMinute").on(t.minute),
  ],
);

export const runs = sqliteTable(
  "runs",
  {
    rev: integer().primaryKey(),
    strategy: text().notNull(),
    version: text().notNull(),
    title: text().notNull(),
    at: text().notNull(),
    took: integer().notNull(),
    end: text().notNull(),
    last: text().notNull(),
    steps: text().notNull(),
    left: integer().notNull(),
  },
  (t) => [index("runsByStrategy").on(t.strategy, t.rev)],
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
