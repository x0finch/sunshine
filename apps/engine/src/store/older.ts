// What an engine of the time before names were written in camelCase left in its storage. Its columns,
// the names of its machines and the keys of what it kept are written as they are now, once, before
// anything is read: an engine that found nothing under the new names would start as if it had no
// orders, no keys and no emergency stop.
import type { Database } from "bun:sqlite";

const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const camel = (name: string): string =>
  SNAKE.test(name) ? name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()) : name;

/** What had another name then, beside how it was written. */
const NOW: Record<string, string> = { venue: "capability" };
/** Only keys: a value is somebody's word, an exchange's or a strategy's, and stays as it was said. */
function renamed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renamed);
  if (value === null || typeof value !== "object") return value;
  const named = (key: string): string => NOW[key] ?? camel(key);
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [named(key), renamed(v)]));
}
type Kept = Record<string, unknown>;
/** What only one kind of thing had otherwise: a key said its `role`, and a strategy named a key it
 * had not with null. The keys themselves stay as they were sealed, so none has to be typed again. */
const OF: Record<string, (data: Kept) => Kept> = {
  exchangeKey: ({ role, ...rest }) => (role === undefined ? rest : { ...rest, secret: role }),
  strategyRun: (data) => {
    const chosen = Object.entries((data.keys ?? {}) as Kept).filter(([, id]) => id !== null);
    return { ...data, keys: Object.fromEntries(chosen) };
  },
};

/** The tables that keep something written as JSON, and what a row of each is found by. */
const KEPT = { things: ["machine", "id"], packages: ["seq"], outbox: ["rev"] };

export function carryOver(db: Database): void {
  const columns = db.query("SELECT name FROM pragma_table_info('history')").all() as {
    name: string;
  }[];
  if (!columns.some((c) => c.name === "from_state")) return;
  db.transaction(() => {
    db.run("ALTER TABLE history RENAME COLUMN from_state TO fromState");
    db.run("ALTER TABLE history RENAME COLUMN to_state TO toState");
    for (const table of ["things", "history"]) {
      const machines = db.query(`SELECT DISTINCT machine FROM ${table}`).all() as {
        machine: string;
      }[];
      for (const { machine } of machines)
        db.query(`UPDATE ${table} SET machine = ? WHERE machine = ?`).run(camel(machine), machine);
    }
    for (const [table, by] of Object.entries(KEPT)) {
      const rows = db.query(`SELECT ${by.join()}, data FROM ${table}`).all() as Record<
        string,
        string | number
      >[];
      const where = by.map((column) => `${column} = ?`).join(" AND ");
      const update = db.query(`UPDATE ${table} SET data = ? WHERE ${where}`);
      for (const row of rows) {
        const read = renamed(JSON.parse(String(row.data))) as Kept;
        const own = table === "things" ? OF[String(row.machine)] : undefined;
        const data = JSON.stringify(own ? own(read) : read);
        update.run(data, ...by.map((column) => row[column]!));
      }
    }
  })();
}

/** A draft was closed when a newer one came in, while drafts may now wait side by side. What an
 * engine of that time closed is forgotten, as a draft is that was passed over: its author has it. */
export function forgetClosed(db: Database): void {
  const closed = "SELECT id FROM things WHERE machine = 'packageVersion' AND state = 'closed'";
  db.transaction(() => {
    db.run(`DELETE FROM packages WHERE id IN (${closed})`);
    db.run(`DELETE FROM history WHERE machine = 'packageVersion' AND id IN (${closed})`);
    db.run("DELETE FROM things WHERE machine = 'packageVersion' AND state = 'closed'");
  })();
}
