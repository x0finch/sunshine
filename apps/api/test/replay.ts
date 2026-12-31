// The back end called in this process, its database answering for real once and from memory after
// that: what is left is the Worker's own work.
import { app } from "../src/index.ts";
import type { Env } from "../src/env.ts";
import type { Call } from "./load.ts";
import { ORIGIN } from "./worker.ts";

export interface Cost {
  queries: number;
  read: number;
  written: number;
}
/** What the database answered to one call, in order, as the text the Worker had to read. */
export interface Tape {
  answers: string[];
  cost: Cost;
}

function database(ask: (list: [string, unknown[]][]) => Promise<string>): D1Database {
  const send = async (list: [string, unknown[]][]) => JSON.parse(await ask(list)) as D1Result[];
  const prepare = (sql: string, values: unknown[] = []) => {
    const all = async () => (await send([[sql, values]]))[0]!;
    return {
      asked: [sql, values] as [string, unknown[]],
      bind: (...v: unknown[]) => prepare(sql, v),
      all,
      run: all,
      // The rows as lists, which is how Drizzle reads what it selects by name.
      raw: async () =>
        (await all()).results.map((row) => Object.values(row as Record<string, unknown>)),
      first: async (column?: string) => {
        const row = (await all()).results[0] as Record<string, unknown> | undefined;
        return row === undefined ? null : column === undefined ? row : row[column];
      },
    };
  };
  return {
    prepare,
    batch: (list: { asked: [string, unknown[]] }[]) => send(list.map((s) => s.asked)),
  } as unknown as D1Database;
}

export const requestOf = ({ url, init: { as, ...init } }: Call): Request => {
  const headers = new Headers(init.headers as Record<string, string>);
  if (typeof as === "string") headers.set("authorization", `Bearer ${as}`);
  else {
    if (as) headers.set("cookie", as.cookie);
    headers.set("origin", ORIGIN);
  }
  if (init.body) headers.set("content-type", "application/json");
  return new Request(ORIGIN + url, { ...init, headers });
};

type Vars = Omit<Env, "DB" | "HUB">;
/** No engine is on the line here: what is measured is the Worker's own work. */
const HUB = {
  getByName: () => ({
    say: () => Promise.resolve(0),
    look: () => Promise.resolve(),
    fetch: () => Promise.resolve(new Response(null, { status: 426 })),
  }),
} as unknown as Env["HUB"];
/** Answers a call and ends what it left for later, which counts as its work too. */
async function answer(request: Request, env: Env): Promise<Response> {
  const later: Promise<unknown>[] = [];
  const r = await app.fetch(request, env, {
    waitUntil: (work: Promise<unknown>) => later.push(work),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext);
  await Promise.all(later);
  return r;
}
export async function record(db: D1Database, vars: Vars, call: Call) {
  const tape: Tape = { answers: [], cost: { queries: 0, read: 0, written: 0 } };
  const DB = database(async (list) => {
    const out = await db.batch(list.map(([sql, v]) => db.prepare(sql).bind(...v)));
    for (const { meta } of out) {
      tape.cost.queries++;
      tape.cost.read += meta.rows_read;
      tape.cost.written += meta.rows_written;
    }
    const text = JSON.stringify(out);
    tape.answers.push(text);
    return text;
  });
  const r = await answer(requestOf(call), { ...vars, DB, HUB });
  return { tape, status: r.status, bytes: (await r.arrayBuffer()).byteLength };
}

export async function replay(tape: Tape, vars: Vars, request: Request): Promise<void> {
  let i = 0;
  const DB = database(async () => tape.answers[i++]!);
  await (await answer(request, { ...vars, DB, HUB })).arrayBuffer();
}
