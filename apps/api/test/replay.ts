// The back end called in this process, its database answering for real once and from memory after
// that: what is left is the Worker's own work.
import { start } from "../src/auth.ts";
import { app } from "../src/index.ts";
import type { Env } from "../src/env.ts";
import type { Call } from "./load.ts";
import { ORIGIN } from "./worker.ts";

export interface Cost {
  queries: number;
  read: number;
  written: number;
}
/** What the database answered to one call: to each statement its answers in order, as the text the
 * Worker had to read. By statement and not by turn, for Better Auth clears what has run out only
 * every so often, and a call played again may leave that out. */
export interface Tape {
  answers: Record<string, string[]>;
  cost: Cost;
}
const NOTHING = JSON.stringify({ success: true, results: [], meta: { changes: 0 } });

function database(ask: (list: [string, unknown[]][]) => Promise<string[]>): D1Database {
  const send = async (list: [string, unknown[]][]) =>
    (await ask(list)).map((text) => JSON.parse(text) as D1Result);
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
  const tape: Tape = { answers: {}, cost: { queries: 0, read: 0, written: 0 } };
  const DB = database(async (list) => {
    const out = await db.batch(list.map(([sql, v]) => db.prepare(sql).bind(...v)));
    for (const { meta } of out) {
      tape.cost.queries++;
      tape.cost.read += meta.rows_read;
      tape.cost.written += meta.rows_written;
    }
    const texts = out.map((answer) => JSON.stringify(answer));
    list.forEach(([sql], i) => (tape.answers[sql] ??= []).push(texts[i]!));
    return texts;
  });
  const r = await answer(requestOf(call), { ...vars, DB, HUB });
  return { tape, status: r.status, bytes: (await r.arrayBuffer()).byteLength };
}

/** The database of a tape, the same one each time it is played: what the Worker builds once for a
 * database, as Better Auth is, it builds once here too, as where it is deployed. */
const played = new WeakMap<Tape, { DB: D1Database; again: () => void }>();
function databaseOf(tape: Tape) {
  let turn: Record<string, number> = {};
  const DB = database(async (list) =>
    list.map(([sql]) => {
      const i = (turn[sql] = (turn[sql] ?? -1) + 1);
      return tape.answers[sql]?.[i] ?? NOTHING;
    }),
  );
  return { DB, again: () => void (turn = {}) };
}
/** What the Worker does where it starts, before its first call (src/worker.ts). */
export async function started(tape: Tape, vars: Vars): Promise<void> {
  const kept = played.get(tape) ?? databaseOf(tape);
  played.set(tape, kept);
  await start({ ...vars, DB: kept.DB, HUB });
}
export async function replay(tape: Tape, vars: Vars, request: Request): Promise<void> {
  const kept = played.get(tape) ?? databaseOf(tape);
  played.set(tape, kept);
  kept.again();
  await (await answer(request, { ...vars, DB: kept.DB, HUB })).arrayBuffer();
}
