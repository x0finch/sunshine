// What an engine of the time before names were written in camelCase left in its storage. Its columns,
// the names of its machines and the keys of what it kept are written as they are now, once, before
// anything is read: an engine that found nothing under the new names would start as if it had no
// orders, no keys and no emergency stop.
import type { Database } from "bun:sqlite";

const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const camel = (name: string): string =>
  SNAKE.test(name) ? name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()) : name;

/** Only keys: a value is somebody's word, an exchange's or a strategy's, and stays as it was said. */
function renamed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renamed);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [camel(key), renamed(v)]));
}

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
        const data = JSON.stringify(renamed(JSON.parse(String(row.data))));
        update.run(data, ...by.map((column) => row[column]!));
      }
    }
  })();
}
