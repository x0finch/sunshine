// What each endpoint and tool costs in CPU with as much stored as there can be, in milliseconds:
// `bun run --filter @sunshine/api cpu [part of a name]`. Cloudflare allows 10 on the free plan, and
// waiting for the database is not counted. The first figure is the usual, the second that of the
// first call in a new process, where nothing is compiled yet.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { cases, fill, type Call } from "./load.ts";
import { record, replay, requestOf, started, type Tape } from "./replay.ts";
import { BETTER_AUTH_SECRET, ORIGIN, PUSH_URL, SETUP_HASH, start, TELEGRAM } from "./worker.ts";

const vars = {
  ORIGIN,
  RP_ID: "sunshine.test",
  BETTER_AUTH_SECRET,
  SETUP_HASH,
  PUSH_URL,
  ...TELEGRAM,
};
const FILE = "/tmp/one-call.json";
const used = (since: NodeJS.CpuUsage) => {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
};

if (process.argv[2] === "--first") {
  const { call, tape } = JSON.parse(readFileSync(FILE, "utf8")) as { call: Call; tape: Tape };
  const request = requestOf(call);
  // As where it is deployed: what the Worker builds at its start is not its first call's to pay.
  await started(tape, vars);
  const before = process.cpuUsage();
  await replay(tape, vars, request);
  console.log(used(before));
  process.exit();
}

const TIMES = 200;
const w = await start();
const filled = await fill(w);
console.log("  usual   first  queries     read  written     bytes");
for (const c of cases(w, filled)) {
  if (process.argv[2] && !c.name.includes(process.argv[2])) continue;
  const [call] = await c.calls(1);
  const { tape, status, bytes } = await record(w.db, vars, call!);
  const { queries, read, written } = tape.cost;
  // Enough for the engine to have compiled what is used, as in a Worker that is asked all day.
  for (let i = 0; i < 100; i++) await replay(tape, vars, requestOf(call!));
  const requests = Array.from({ length: TIMES }, () => requestOf(call!));
  const before = process.cpuUsage();
  for (const r of requests) await replay(tape, vars, r);
  const usual = used(before) / TIMES;
  const as = call!.init.as;
  writeFileSync(
    FILE,
    JSON.stringify({
      call: {
        ...call,
        init: { ...call!.init, as: typeof as === "object" ? { cookie: as.cookie } : as },
      },
      tape,
    }),
  );
  const first = Array.from({ length: 7 }, () =>
    Number(
      spawnSync(process.execPath, [import.meta.filename, "--first"], { encoding: "utf8" }).stdout,
    ),
  ).sort((a, b) => a - b)[3]!;
  const n = (v: number | string, width: number) => String(v).padStart(width);
  console.log(
    `${n(usual.toFixed(1), 7)}${n(first.toFixed(1), 8)}${n(queries, 9)}${n(read, 9)}${n(written, 9)}${n(bytes, 10)}  ${status} ${c.name}`,
  );
}
await w.mf.dispose();
