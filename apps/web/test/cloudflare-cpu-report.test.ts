// The CF CPU test's report: each rehearsal request's CPU time as Cloudflare logged it, found by
// the tag the rehearsal put on it. Run as the workflow runs it, against a stand-in for the
// telemetry query API that answers with invocation logs.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

const run = promisify(execFile);
const SCRIPT = new URL("../../../ops/cloudflare/cpu-report.mjs", import.meta.url).pathname;
const ACCOUNT = "a".repeat(32);
const FN = "c".repeat(64);
const HOST = "https://sunshine-console-cputest.example.workers.dev";

let server: Server;
let base: string;
let queries: { from: number; to: number; filters: unknown }[];
let events: Record<string, unknown>[];

beforeEach(async () => {
  queries = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer test-token") {
        res.statusCode = 403;
        return res.end(JSON.stringify({ success: false, errors: [{ message: "bad token" }] }));
      }
      const q = JSON.parse(body);
      queries.push({ ...q.timeframe, filters: q.parameters.filters });
      const inWindow = events.filter(
        (e) =>
          (e.timestamp as number) >= q.timeframe.from && (e.timestamp as number) < q.timeframe.to,
      );
      res.end(JSON.stringify({ success: true, result: { events: { events: inWindow } } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/client/v4`;
});

afterEach(() => new Promise<void>((done) => server.close(() => done())));

const invocation = (timestamp: number, path: string, cpuTimeMs: number) => ({
  timestamp,
  $metadata: { url: `${HOST}${path}` },
  $workers: { scriptName: "sunshine-console-cputest", cpuTimeMs },
});

test("reports each kind of request with the CPU time Cloudflare logged for it, and flags those over 10 ms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cpu-"));
  const build = join(dir, "build");
  mkdirSync(join(build, "assets"), { recursive: true });
  writeFileSync(
    join(build, "assets", "server-fn-resolver-x.js"),
    `{"${FN}": {\n functionName: "listPending_createServerFn_handler"}}`,
  );
  // What the rehearsal sent: the agent's requests through cpu.mjs, the human's from the browser.
  writeFileSync(
    join(dir, "cpu.json"),
    JSON.stringify([
      {
        method: "POST",
        path: "/api/mcp",
        name: "submit_order_request",
        probe: "agent-1",
        status: 200,
      },
      { method: "POST", path: "/api/mcp", name: "tools/list", probe: "agent-2", status: 200 },
    ]),
  );
  writeFileSync(
    join(dir, "probes-browser.jsonl"),
    [
      { probe: "human-0", method: "GET", path: `/_serverFn/${FN}` },
      { probe: "human-1", method: "POST", path: "/api/auth/passkey/verify-authentication" },
    ]
      .map((p) => JSON.stringify(p))
      .join("\n"),
  );
  const t0 = 1_800_000_000_000;
  events = [
    invocation(t0 + 1_000, "/api/mcp?probe=agent-1", 12.5),
    invocation(t0 + 2_000, "/api/mcp?probe=agent-2", 1.25),
    invocation(t0 + 70_000, `/_serverFn/${FN}?payload=x&probe=human-0`, 3),
    // A request no one in the run sent: not counted.
    invocation(t0 + 3_000, "/api/mcp?probe=someone-else", 50),
    // A log line of a request, not its invocation: no CPU time.
    { timestamp: t0 + 1_000, $metadata: { url: `${HOST}/api/mcp?probe=agent-1` }, $workers: {} },
  ];

  const out = join(dir, "out.json");
  const r = await run(
    "node",
    [SCRIPT, "sunshine-console-cputest", String(t0), String(t0 + 120_000), dir, build, out],
    {
      env: {
        PATH: process.env.PATH,
        CLOUDFLARE_API_BASE_URL: base,
        CLOUDFLARE_API_TOKEN: "test-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      },
    },
  );

  expect(r.stdout).toContain("4 requests sent, 3 found in the logs.");
  expect(r.stdout).toContain("| POST mcp submit_order_request | 1 | 1 | 12.5 | 12.5 | 1 |");
  expect(r.stdout).toContain("| POST mcp tools/list | 1 | 1 | 1.25 | 1.25 | 0 |");
  expect(r.stdout).toContain("| GET serverFn listPending | 1 | 1 | 3 | 3 | 0 |");
  expect(r.stdout).toContain(
    "| POST /api/auth/passkey/verify-authentication | 1 | 0 | - | - | 0 |",
  );
  expect(r.stdout).not.toContain("test-token");
  const rows = JSON.parse(readFileSync(out, "utf8")) as { probe: string; cpuMs: number | null }[];
  expect(Object.fromEntries(rows.map((x) => [x.probe, x.cpuMs]))).toEqual({
    "agent-1": 12.5,
    "agent-2": 1.25,
    "human-0": 3,
    "human-1": null,
  });
  // A minute a query, only this Worker's logs.
  expect(queries.map((q) => q.to - q.from)).toEqual([60_000, 60_000]);
  expect(queries[0].filters).toEqual([
    {
      key: "$workers.scriptName",
      operation: "eq",
      type: "string",
      value: "sunshine-console-cputest",
    },
  ]);
});
