// Cloudflare's own CPU time for each console request of a rehearsal run against a deployed
// console (workflow CF CPU test). The rehearsal tagged every request that runs the Worker with
// a `probe` query parameter (ops/rehearsal/cpu.mjs for the agent, browser.cjs for the human);
// this reads the Worker's invocation logs (Workers Logs, field `$workers.cpuTimeMs`) through
// the telemetry query API and matches them by that tag.
//
//   node cpu-report.mjs <worker name> <from ms> <to ms> <rehearsal dir> <server build dir> <out.json>
// Needs CLOUDFLARE_API_TOKEN (Workers Observability: Read) and CLOUDFLARE_ACCOUNT_ID. Prints a
// Markdown table per request kind; writes every request with its CPU time to <out.json>.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const API = process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4";
const LIMIT_MS = 10;
const [worker, from, to, dir, build, out] = process.argv.slice(2);
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!worker || !out || !token || !account) {
  console.error("usage: cpu-report.mjs <worker> <from ms> <to ms> <dir> <build> <out.json>");
  process.exit(2);
}

/** Server functions by the hash in their path, as the build names them. */
const names = new Map();
for (const f of readdirSync(`${build}/assets`).filter((f) => f.includes("server-fn-resolver"))) {
  const text = readFileSync(`${build}/assets/${f}`, "utf8");
  for (const m of text.matchAll(/"([0-9a-f]{64})": \{\s*functionName: "([A-Za-z0-9]+)_/g))
    names.set(m[1], m[2]);
}
const kind = (path, name) => {
  const fn = /^\/_serverFn\/([0-9a-f]{64})/.exec(path)?.[1];
  if (fn) return `serverFn ${names.get(fn) ?? fn.slice(0, 12)}`;
  if (path === "/api/mcp") return `mcp ${name ?? "(no body)"}`;
  return path.replace(/\/[0-9a-f]{64}/g, "/<hash>");
};

// What the rehearsal sent, by tag.
const sent = new Map();
for (const r of JSON.parse(readFileSync(`${dir}/cpu.json`, "utf8"))) {
  if (r.probe) sent.set(r.probe, { method: r.method, kind: kind(r.path, r.name), status: r.status });
}
const browserProbes = `${dir}/probes-browser.jsonl`;
if (existsSync(browserProbes)) {
  for (const line of readFileSync(browserProbes, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    sent.set(r.probe, { method: r.method, kind: kind(r.path) });
  }
}

async function query(fromMs, toMs) {
  const res = await fetch(`${API}/accounts/${account}/workers/observability/telemetry/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      queryId: "sunshine-cpu-report",
      timeframe: { from: fromMs, to: toMs },
      view: "events",
      limit: 2000,
      parameters: {
        filters: [{ key: "$workers.scriptName", operation: "eq", type: "string", value: worker }],
      },
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.success === false) {
    // The API's own error, never the token.
    throw new Error(`telemetry query: HTTP ${res.status} ${JSON.stringify(body?.errors ?? "")}`);
  }
  return body?.result?.events?.events ?? [];
}

// One query answers at most 2,000 events: ask a minute at a time.
const events = [];
for (let t = Number(from); t < Number(to); t += 60_000) {
  const got = await query(t, Math.min(t + 60_000, Number(to)));
  if (got.length >= 2000) console.error(`warning: a minute from ${t} hit 2000 events; some missed`);
  events.push(...got);
}

const cpu = new Map();
for (const e of events) {
  const ms = e?.$workers?.cpuTimeMs;
  const url = e?.$metadata?.url ?? e?.$workers?.event?.request?.url;
  if (typeof ms !== "number" || typeof url !== "string") continue;
  const probe = new URL(url).searchParams.get("probe");
  if (probe && sent.has(probe)) cpu.set(probe, Math.max(cpu.get(probe) ?? 0, ms));
}

const rows = [...sent].map(([probe, r]) => ({ probe, ...r, cpuMs: cpu.get(probe) ?? null }));
writeFileSync(out, JSON.stringify(rows, null, 1));

const byKind = new Map();
for (const r of rows) {
  const k = `${r.method} ${r.kind}`;
  byKind.set(k, [...(byKind.get(k) ?? []), r.cpuMs]);
}
const lines = [
  `CPU time per request of Worker \`${worker}\`, from Workers Logs (\`$workers.cpuTimeMs\`).`,
  `${rows.length} requests sent, ${cpu.size} found in the logs.`,
  "",
  "| request | count | found | median ms | max ms | over 10 ms |",
  "|---|---:|---:|---:|---:|---:|",
];
for (const [k, all] of [...byKind].sort(([a], [b]) => a.localeCompare(b))) {
  const found = all.filter((v) => v !== null).sort((a, b) => a - b);
  const median = found.length ? found[Math.floor((found.length - 1) / 2)] : null;
  const max = found.length ? found[found.length - 1] : null;
  lines.push(
    `| ${k} | ${all.length} | ${found.length} | ${median ?? "-"} | ${max ?? "-"} | ${found.filter((v) => v > LIMIT_MS).length} |`,
  );
}
console.log(lines.join("\n"));
