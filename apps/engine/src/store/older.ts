// What an engine before this one kept on its own disk, read once when this one first starts: from then
// on the frontend keeps it (0012_engine.sql), and this file goes with the disk.
//
// What an engine of the time before names were written in camelCase left in its storage. Its columns,
// the names of its machines and the keys of what it kept are written as they are now, once, before
// anything is read: an engine that found nothing under the new names would start as if it had no
// orders, no keys and no emergency stop.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StoredThing } from "@sunshine/shared/records";
import { keyBinding } from "@sunshine/shared/requests";
import { Seal } from "../keys/seal.ts";
import type { KeyData } from "./things.ts";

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

/** What an engine before kept on its own disk, as the frontend is to keep it from now on. */
export interface FromDisk {
  things: StoredThing[];
  transitions: {
    machine: string;
    id: string;
    seq: number;
    event: string;
    from: string;
    to: string;
    at: string;
  }[];
  points: { strategy: string; name: string; at: string; value: number }[];
  /** What it had not told the frontend yet. */
  untold: { kind: string; data: unknown }[];
}
/** Of a figure's points, those of the last week come over: of what is older the frontend keeps one an
 * hour already. */
const WEEK = 7 * 86_400_000;

/** Reads what an engine before kept in `engine.db`, once, and seals the keys in it anew for the key
 * this engine has: what was sealed to the engine before opens with its key, kept in `seal.key`. Null
 * where there is no such disk. */
export async function fromDisk(data: string, now: Date, to: Seal): Promise<FromDisk | null> {
  const path = join(data, "engine.db");
  if (!existsSync(path)) return null;
  const db = new Database(path);
  try {
    carryOver(db);
    forgetClosed(db);
    const rows = <T>(sql: string, ...given: string[]) => db.query(sql).all(...given) as T[];
    const things = rows<{ machine: string; id: string; state: string; data: string }>(
      "SELECT machine, id, state, data FROM things ORDER BY machine, id",
    ).map((t) => ({ ...t, data: JSON.parse(t.data) as unknown }));
    const keys = things.filter((t) => t.machine === "exchangeKey");
    const sealedOnes = keys.filter((k) => (k.data as KeyData).sealed !== null);
    if (sealedOnes.length) {
      const from = Seal.fromPem(readFileSync(join(data, "seal.key"), "utf8"));
      for (const k of sealedOnes) {
        const key = k.data as KeyData;
        const bound = await keyBinding({
          target: k.id,
          secret: key.secret,
          capability: key.capability,
        });
        key.sealed = await from.moveTo(to, key.sealed!, bound);
      }
    }
    const transitions = rows<{
      machine: string;
      id: string;
      seq: number;
      event: string;
      fromState: string;
      toState: string;
      at: string;
    }>(
      "SELECT machine, id, seq, event, fromState, toState, at FROM history ORDER BY machine, id, seq",
    ).map(({ fromState, toState, ...t }) => ({ ...t, from: fromState, to: toState }));
    const points = rows<{ strategy: string; field: string; at: string; value: number }>(
      "SELECT strategy, field, at, value FROM points WHERE at >= ? ORDER BY strategy, field, at",
      new Date(now.getTime() - WEEK).toISOString(),
    ).map(({ field, ...p }) => ({ ...p, name: field }));
    // Each thing goes on numbering its history from its last line.
    const last = new Map<string, number>();
    for (const t of transitions)
      last.set(`${t.machine}/${t.id}`, Math.max(last.get(`${t.machine}/${t.id}`) ?? 0, t.seq));
    for (const t of things) Object.assign(t, { steps: last.get(`${t.machine}/${t.id}`) ?? 0 });
    // A line of history it had not told is among the history above.
    const untold = rows<{ kind: string; data: string }>(
      "SELECT kind, data FROM outbox WHERE kind != 'transition' ORDER BY rev",
    ).map((r) => ({ kind: r.kind, data: JSON.parse(r.data) as unknown }));
    return { things, transitions, points, untold };
  } finally {
    db.close();
  }
}
