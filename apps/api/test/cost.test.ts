// The free plan allows a request 10 ms of CPU and 50 questions to the database, and a day 5 million
// rows read and 100,000 written. With as much stored as there can be, every call keeps to that.
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { ROUTES } from "../src/index.ts";
import { TOOLS } from "../src/mcp.ts";
import { cases, fill, type Case } from "./load.ts";
import { record, replay, requestOf } from "./replay.ts";
import {
  ENGINE_HASH,
  ORIGIN,
  PUSH_URL,
  SETUP_HASH,
  start,
  TELEGRAM,
  type Worker,
} from "./worker.ts";

const vars = { ORIGIN, RP_ID: "sunshine.test", ENGINE_HASH, SETUP_HASH, PUSH_URL, ...TELEGRAM };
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
  await w.db.prepare("UPDATE engine_link SET last_seen = ?").bind(new Date().toISOString()).run();
  expect((await record(w.db, vars, call!)).tape.cost.written).toBe(0);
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
  expect(missing).toEqual(["POST /api/setup", "MCP tell_strategy"]);
});
