// The tables of the engine's own storage: a file on the machine's own disk, made new at every start
// from what is kept in D1, and never kept itself.
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Every thing as it is now; `steps` is how many lines of history it has. */
export const things = sqliteTable(
  "things",
  {
    machine: text().notNull(),
    id: text().notNull(),
    state: text().notNull(),
    data: text().notNull(),
    steps: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.machine, t.id] })],
);

/** The history of the machines whose history is read back; of others the frontend has it. */
export const history = sqliteTable(
  "history",
  {
    n: integer().primaryKey({ autoIncrement: true }),
    machine: text().notNull(),
    id: text().notNull(),
    event: text().notNull(),
    toState: text().notNull(),
  },
  (t) => [index("historyOf").on(t.machine, t.id, t.n)],
);

/** What the frontend is to be told, in the order it was made. */
export const outbox = sqliteTable(
  "outbox",
  {
    rev: integer().primaryKey(),
    state: text().notNull(),
    kind: text().notNull(),
    id: text().notNull(),
    data: text().notNull(),
  },
  (t) => [index("outboxOf").on(t.kind, t.id), index("outboxState").on(t.state, t.rev)],
);

/** The highest number given out of each. */
export const counters = sqliteTable("counters", {
  name: text().primaryKey(),
  value: integer().notNull(),
});

/** What the storage keeps count of itself: the last report's number, the last package taken in. */
export const marks = sqliteTable("marks", {
  name: text().primaryKey(),
  value: integer().notNull(),
});

/** Submitted packages, which never change. `data` is the package as the frontend handed it over. */
export const packages = sqliteTable(
  "packages",
  {
    id: text().primaryKey(),
    seq: integer().notNull(),
    package: text().notNull(),
    data: text().notNull(),
  },
  (t) => [index("packagesOf").on(t.package, t.seq)],
);

/** The last value kept of each figure, as JSON. */
export const lastPoints = sqliteTable(
  "lastPoints",
  { strategy: text().notNull(), field: text().notNull(), value: text().notNull() },
  (t) => [primaryKey({ columns: [t.strategy, t.field] })],
);

/** Every point this engine kept, and those read back from D1 for a strategy that asked. The engine's
 * own are sent a minute at a time, once the minute is over; `sent` once they are, or when read back. */
export const points = sqliteTable(
  "points",
  {
    strategy: text().notNull(),
    field: text().notNull(),
    at: text().notNull(),
    /** Whatever the strategy held in the field, as JSON. */
    value: text().notNull(),
    /** The first sixteen characters of `at`. */
    minute: text().notNull(),
    sent: integer({ mode: "boolean" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.strategy, t.field, t.at] }),
    index("pointsToSend").on(t.sent, t.minute),
  ],
);

/** Of each figure whose course was read back, from when it is whole here; `cut` when D1 answered with
 * as many as were asked for, so that it is whole only from its oldest point. */
export const courses = sqliteTable(
  "courses",
  {
    strategy: text().notNull(),
    field: text().notNull(),
    since: text().notNull(),
    cut: integer({ mode: "boolean" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.strategy, t.field] })],
);

/** The tables above, made in a new file. */
export const SCHEMA = `
CREATE TABLE things (
  machine TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL,
  steps INTEGER NOT NULL, PRIMARY KEY (machine, id)
) WITHOUT ROWID;
CREATE TABLE history (
  n INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, id TEXT NOT NULL,
  event TEXT NOT NULL, toState TEXT NOT NULL
);
CREATE INDEX historyOf ON history (machine, id, n);
CREATE TABLE outbox (
  rev INTEGER PRIMARY KEY, state TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX outboxOf ON outbox (kind, id);
CREATE INDEX outboxState ON outbox (state, rev);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE marks (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE packages (
  id TEXT PRIMARY KEY, seq INTEGER NOT NULL, package TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX packagesOf ON packages (package, seq);
CREATE TABLE lastPoints (
  strategy TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (strategy, field)
) WITHOUT ROWID;
CREATE TABLE points (
  strategy TEXT NOT NULL, field TEXT NOT NULL, at TEXT NOT NULL, value TEXT NOT NULL,
  minute TEXT NOT NULL, sent INTEGER NOT NULL, PRIMARY KEY (strategy, field, at)
) WITHOUT ROWID;
CREATE INDEX pointsToSend ON points (sent, minute);
CREATE TABLE courses (
  strategy TEXT NOT NULL, field TEXT NOT NULL, since TEXT NOT NULL, cut INTEGER NOT NULL,
  PRIMARY KEY (strategy, field)
) WITHOUT ROWID;
`;
