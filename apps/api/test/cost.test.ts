// The free plan allows a request 10 ms of CPU and 50 questions to the database, and a day 5 million
// rows read and 100,000 written. With as much stored as there can be, every call keeps to that.
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { ROUTES } from "../src/index.ts";
import { TOOLS } from "../src/mcp.ts";
import { cases, fill, type Case } from "./load.ts";
import { record, replay, requestOf } from "./replay.ts";
import {
  BETTER_AUTH_SECRET,
  ORIGIN,
  post,
  PUSH_URL,
  SETUP_HASH,
  start,
  TELEGRAM,
  type Worker,
} from "./worker.ts";

const vars = {
  ORIGIN,
  RP_ID: "sunshine.test",
  BETTER_AUTH_SECRET,
  SETUP_HASH,
  PUSH_URL,
  ...TELEGRAM,
};
let w: Worker;
let all: Case[];
beforeAll(async () => {
  w = await start();
  all = cases(w, await fill(w));
}, 120_000);
afterAll(() => w.mf.dispose());

/** What a page left open, or the engine, asks for every few seconds. */
const OFTEN = [
  "GET /api/board",
  "GET /api/orders/1995",
  "GET /api/strategies/strategy-0",
  "GET /api/notices",
  "POST /engine/sync empty",
  // A page of a figure's course: an engine that starts asks twenty of each figure a strategy reads.
  "GET /engine/points",
  "GET /engine/points, values of 8 KB",
  // What a strategy's page asks for of a field that holds anything but a number.
  "GET /api/strategies/strategy-0/points",
  "GET /api/strategies/strategy-0/points, values of 8 KB",
];

it("every call keeps to what the free plan allows, and what is asked often reads little", async () => {
  const over: string[] = [];
  for (const c of all) {
    const [call] = await c.calls(1);
    const { tape, status } = await record(w.db, vars, call!);
    if (status >= 500) over.push(`${c.name}: answered ${status}`);
    const { queries, read } = tape.cost;
    if (queries > 40) over.push(`${c.name}: ${queries} questions`);
    const rows = OFTEN.includes(c.name) ? 1_000 : 100_000;
    if (read > rows) over.push(`${c.name}: ${read} rows read`);
    const run = async (times: number) => {
      const requests = Array.from({ length: times }, () => requestOf(call!));
      const before = process.cpuUsage();
      for (const r of requests) await replay(tape, vars, r);
      const { user, system } = process.cpuUsage(before);
      return (user + system) / 1000 / times;
    };
    await run(50);
    const ms = await run(50);
    if (ms > 10) over.push(`${c.name}: ${ms.toFixed(1)} ms`);
  }
  expect(over).toEqual([]);
}, 300_000);

it("the engine calling again and again with nothing to say writes nothing", async () => {
  const sync = all.find((c) => c.name === "POST /engine/sync empty")!;
  // Nothing to say, so no message either that Telegram did not take and that comes due again.
  await w.db.prepare("DELETE FROM notices WHERE state != 'sent'").run();
  const [call] = await sync.calls(1);
  await record(w.db, vars, call!);
  // Heard of just now, so that writing down every few seconds that it is there does not come due.
  await w.db.prepare("UPDATE engineLink SET lastSeen = ?").bind(new Date().toISOString()).run();
  expect((await record(w.db, vars, call!)).tape.cost.written).toBe(0);
});

it("what a strategy and its version say every minute is one row each, as long as their state stays", async () => {
  const strategy = await w.db
    .prepare("SELECT id, data FROM records WHERE kind = 'strategy' LIMIT 1")
    .first<{ id: string; data: string }>();
  const version = await w.db
    .prepare("SELECT id, state FROM versions WHERE state != 'dropped' LIMIT 1")
    .first<{ id: string; state: string }>();
  let rev = 50_000_000;
  const written = async (uploads: { kind: string; data: object }[]): Promise<number> => {
    const turn = w.db.prepare("SELECT generation FROM engineGeneration WHERE id = 'engine'");
    const generation = await turn.first<number>("generation");
    const body = { after: 1e9, uploads: uploads.map((u) => ({ ...u, rev: ++rev })), generation };
    const call = { url: "/engine/sync", init: { ...post(body), as: await w.engine() } };
    await w.db.prepare("UPDATE engineLink SET lastSeen = ?").bind(new Date().toISOString()).run();
    return (await record(w.db, vars, call)).tape.cost.written;
  };
  await w.db.prepare("DELETE FROM notices WHERE state != 'sent'").run();
  await w.db.prepare("DELETE FROM pushes WHERE state != 'sent'").run();
  const said = JSON.parse(strategy!.data) as { report: object; state: string };
  const now = (n: number) => ({ ...said, report: { ...said.report, n } });
  // Once as the engine says it: what was put here to fill the database has other columns.
  await written([{ kind: "strategy", data: now(0) }]);
  expect(await written([{ kind: "strategy", data: now(1) }])).toBe(1);
  // Said twice before it is taken: the later one stands.
  expect(
    await written([
      { kind: "strategy", data: now(2) },
      { kind: "strategy", data: now(3) },
    ]),
  ).toBe(1);
  const stored = await w.db
    .prepare("SELECT data ->> '$.report.n' n, rev FROM records WHERE kind = 'strategy' AND id = ?")
    .bind(strategy!.id)
    .first();
  expect(stored).toEqual({ n: 3, rev });
  // Another state is found by its index again.
  expect(await written([{ kind: "strategy", data: { ...now(4), state: "asleep" } }])).toBe(4);
  const found = await w.db
    .prepare("SELECT id FROM records WHERE kind = 'strategy' AND state = 'asleep'")
    .all();
  expect(found.results).toEqual([{ id: strategy!.id }]);
  const result = (n: number, state = version!.state) => ({
    kind: "version",
    data: { id: version!.id, state, blocked: "", dropped: [], result: n, release: 1 },
  });
  expect(await written([result(1.5)])).toBe(1);
  const other = version!.state === "retired" ? "current" : "retired";
  expect(await written([result(2.5, other)])).toBe(2);
  const kept = await w.db
    .prepare("SELECT state, result FROM versions WHERE id = ?")
    .bind(version!.id)
    .first();
  expect(kept).toEqual({ state: other, result: 2.5 });
  // G3: a run is two rows, its own and its index's. The three strategies, with the timetables of
  // step two, run some 300 times a day and 10 times, and the time of day's once: well under 2,000.
  const run = {
    ...{ strategy: "sma", version: "sma@1", title: "看浮亏", at: new Date().toISOString() },
    ...{ took: 900, end: "done", last: "没有超过", left: 0 },
    steps: Array.from({ length: 40 }, () => ({ kind: "log", text: "x".repeat(500) })),
  };
  expect(await written([{ kind: "run", data: run }])).toBe(2);
});

it("no endpoint and no tool is left out", () => {
  const names = all.map((c) => c.name);
  const missing = [
    ...ROUTES.filter((r) => r.path !== "/mcp").map((r) => [r.method.toUpperCase(), r.path]),
    ...Object.keys(TOOLS).map((t) => ["MCP", t]),
  ]
    .map(([how, what]) => `${how} ${what}`)
    .filter((name) => {
      const like = new RegExp(`^${name.replace(/:\w+/g, "[^/ ,]+")}(?=$|[ ,])`);
      return !names.some((n) => like.test(n));
    });
  // Setting up is done once in a lifetime; telling waits for the engine and does nothing else.
  expect(missing).toEqual(["POST /api/setup", "MCP tellStrategy"]);
});
