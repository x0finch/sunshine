// CPU time per request of the console Worker under wrangler dev. A pass-through proxy in front
// of it notes when each request starts and ends; the CPU time is what the Worker's workerd
// process spent meanwhile (every thread, /proc/<pid>/task/*/schedstat, read every 2 ms).
// Local workerd enforces no CPU limit and runs on this machine's CPU, not Cloudflare's: the
// numbers compare request kinds, they are not the figure Cloudflare counts. A request that
// overlaps another is charged everything spent in its window, so its figure is an upper bound.
//
//   node cpu.mjs <listen port> <wrangler dev port | console URL> <server build dir> <stop file> <out.json>
// Serves until <stop file> exists, then writes every request with its CPU time. The build dir
// names each server function; an MCP request is named by its JSON-RPC method or tool.
// Given a deployed console's URL instead of a port, it measures nothing: it tags each request
// with a `probe` query parameter, by which ops/cloudflare/cpu-report.mjs finds Cloudflare's
// own CPU time for it in Workers Logs.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const [listen, target, build, stopFile, out] = process.argv.slice(2);
const remote = /^https?:\/\//.test(target) ? new URL(target) : null;

// wrangler dev starts two workerd processes: one serves the port and one runs the Worker (the
// one with an inspector); the second is measured.
function workerPid() {
  const all = [];
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (!cmd[0].endsWith("/workerd")) continue;
      const parent = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1];
      all.push({ pid, parent, cmd });
    } catch {
      // gone
    }
  }
  const entry = all.find((w) => w.cmd.some((a) => a.endsWith(`entry=localhost:${target}`)));
  const worker = all.find(
    (w) => w.parent === entry?.parent && w.cmd.some((a) => a.startsWith("--inspector-addr=")),
  );
  return worker?.pid ?? null;
}

function cpuNs(pid) {
  let ns = 0;
  for (const t of readdirSync(`/proc/${pid}/task`)) {
    try {
      ns += Number(readFileSync(`/proc/${pid}/task/${t}/schedstat`, "utf8").split(" ")[0]);
    } catch {
      // the thread ended
    }
  }
  return ns;
}

const names = new Map();
for (const f of readdirSync(`${build}/assets`).filter((f) => f.includes("server-fn-resolver"))) {
  const text = readFileSync(`${build}/assets/${f}`, "utf8");
  for (const m of text.matchAll(/"([0-9a-f]{64})": \{\s*functionName: "([A-Za-z0-9]+)_/g))
    names.set(m[1], m[2]);
}

const requests = [];
const now = () => performance.timeOrigin + performance.now();
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const path = req.url.split("?")[0];
    const r = { method: req.method, path, start: now() };
    requests.push(r);
    const fn = /^\/_serverFn\/([0-9a-f]{64})/.exec(path)?.[1];
    if (fn) r.name = names.get(fn) ?? fn.slice(0, 12);
    if (path === "/api/mcp" && body.length) {
      try {
        const m = JSON.parse(body.toString());
        r.name = m.method === "tools/call" ? m.params?.name : m.method;
      } catch {
        // not JSON; the console answers that itself
      }
    }
    let options = {
      host: "127.0.0.1",
      port: target,
      method: req.method,
      path: req.url,
      headers: req.headers,
    };
    if (remote) {
      r.probe = `agent-${requests.length}`;
      const url = new URL(req.url, remote);
      url.searchParams.set("probe", r.probe);
      options = {
        host: remote.hostname,
        port: remote.port || (remote.protocol === "https:" ? 443 : 80),
        method: req.method,
        path: url.pathname + url.search,
        headers: { ...req.headers, host: remote.host },
      };
    }
    const upstream = (remote?.protocol === "https:" ? https : http).request(
      options,
      (answer) => {
        r.status = answer.statusCode;
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
        answer.on("end", () => (r.end = now()));
      },
    );
    upstream.on("error", () => res.destroy());
    upstream.end(body);
  });
});
server.listen(Number(listen), "localhost");

let pid = null;
const marks = []; // [wall ms, cpu ns]
while (!existsSync(stopFile)) {
  if (!remote) pid ??= workerPid();
  if (pid !== null) {
    try {
      marks.push([now(), cpuNs(pid)]);
    } catch {
      pid = null; // the Worker restarted
    }
  }
  await new Promise((r) => setTimeout(r, 2));
}
server.close();

/** CPU ms spent between two wall times, from the marks around them. */
function spent(from, to) {
  let lo = 0;
  while (lo + 1 < marks.length && marks[lo + 1][0] <= from) lo++;
  let hi = lo;
  while (hi + 1 < marks.length && marks[hi][0] < to) hi++;
  return marks.length ? (marks[hi][1] - marks[lo][1]) / 1e6 : null;
}

const done = requests.filter((r) => r.end !== undefined && !r.path.startsWith("/assets/"));
const report = done.map((r) => ({
  method: r.method,
  path: r.path.startsWith("/_serverFn/") ? "/_serverFn" : r.path,
  ...(r.name ? { name: r.name } : {}),
  ...(r.probe ? { probe: r.probe } : {}),
  status: r.status,
  wallMs: Math.round(r.end - r.start),
  cpuMs: remote ? null : Math.round(spent(r.start, r.end) * 100) / 100,
  overlaps: done.some((o) => o !== r && o.start < r.end && r.start < o.end),
}));
writeFileSync(out, JSON.stringify(report, null, 1));
console.log(`${report.length} requests, ${marks.length} marks`);
