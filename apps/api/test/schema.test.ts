// The tables as the queries know them (src/schema.ts) are the tables the migrations make.
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import * as schema from "../src/schema.ts";
import { start, type Worker } from "./worker.ts";

let w: Worker;
beforeAll(async () => {
  w = await start();
});
afterAll(() => w.mf.dispose());

const all = async <T>(query: string, ...values: unknown[]): Promise<T[]> =>
  (
    await w.db
      .prepare(query)
      .bind(...values)
      .all<T>()
  ).results;
const literal = (value: unknown): string | null => {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? "1" : "0";
  return typeof value === "string" ? `'${value}'` : JSON.stringify(value);
};
const known = Object.values(schema).map((table) => getTableConfig(table as SQLiteTable));

it("names every table there is, and no other", async () => {
  const there = await all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
  );
  expect(known.map((t) => t.name).sort()).toEqual(there.map((t) => t.name).sort());
});

it("says of each column what the database says", async () => {
  for (const table of known) {
    const there = await all<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>(
      'SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid',
      table.name,
    );
    const key = table.primaryKeys[0]?.columns.map((c) => c.name) ?? [];
    const said = table.columns.map((c) => ({
      name: c.name,
      type: c.getSQLType().toUpperCase(),
      // A primary key is never null here, written so or not.
      notnull: 1,
      dflt_value: literal(c.default),
      pk: c.primary ? 1 : key.indexOf(c.name) + 1,
    }));
    const kept = there.map((c) => ({ ...c, notnull: c.notnull || c.pk ? 1 : 0 }));
    const nullable = table.columns.filter((c) => !c.notNull).map((c) => c.name);
    const told = said.map((c) => ({ ...c, notnull: nullable.includes(c.name) ? 0 : 1 }));
    expect({ table: table.name, columns: told }).toEqual({ table: table.name, columns: kept });
  }
});

it("says of each index what the database says", async () => {
  for (const table of known) {
    const lists = await all<{ name: string; unique: number; origin: string; partial: number }>(
      'SELECT name, "unique", origin, partial FROM pragma_index_list(?)',
      table.name,
    );
    const there: { name: string | null; unique: boolean; partial: boolean; columns: string[] }[] =
      [];
    for (const index of lists) {
      // The key's own index says nothing the key does not.
      if (index.origin === "pk") continue;
      const columns = await all<{ name: string }>(
        "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
        index.name,
      );
      there.push({
        // One that SQLite made for a column that is unique has a name of its own making.
        name: index.origin === "c" ? index.name : null,
        unique: index.unique === 1,
        partial: index.partial === 1,
        columns: columns.map((c) => c.name),
      });
    }
    const said = [
      ...table.indexes.map((i) => ({
        name: i.config.name as string | null,
        unique: i.config.unique,
        partial: i.config.where !== undefined,
        columns: i.config.columns.map((c) => (c as { name: string }).name),
      })),
      ...table.columns
        .filter((c) => c.isUnique)
        .map((c) => ({ name: null, unique: true, partial: false, columns: [c.name] })),
      ...table.uniqueConstraints.map((u) => ({
        name: null,
        unique: true,
        partial: false,
        columns: u.columns.map((c) => c.name),
      })),
    ];
    const order = (list: typeof there) => list.map((i) => JSON.stringify(i)).sort();
    expect({ table: table.name, indexes: order(said) }).toEqual({
      table: table.name,
      indexes: order(there),
    });
  }
});
