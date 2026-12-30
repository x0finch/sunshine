// The whole of v3 on this machine for the owner's phone: `bun run --filter @sunshine/e2e phone`.
//
// A cloud session can be reached by nobody, so the phone comes in over Tailscale (`tailnet.ts`). It is
// the stack of the drills under another name: the Worker, the console and the engine as they are
// deployed, with stand-ins for OKX and Telegram, and no data of the deployed platform. The console is
// built again whenever its source changes, and a reload on the phone shows it.
//
// It runs until it is stopped. What it needs to be told, it reads from files in its directory:
// `owner-keys.json`, the public key the console shows after the setup, restarts the engine with it.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keptFor } from "./kept.ts";
import { Stack, TLS } from "./stack.ts";
import { POINTER, tailnet, type Running } from "./tailnet.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url).href);
const join0 = () =>
  tailnet("sunshine-dev", (link) =>
    console.log(`Sign this machine in to your tailnet:\n  ${link}\n`),
  );
let net = await join0();
const names = { rp: net.host, console: `https://${net.host}`, pages: `https://${net.host}:8443` };
const s = new Stack(names);
s.build();
// With what was kept of an earlier one the owner is known from the start: he signs in with the
// passkey his phone has, and sets nothing up.
const kept = keptFor(net.host);
const { id, publicKey, spki } = kept?.passkey ?? { id: "", publicKey: "", spki: "" };
const at = new Date().toISOString();
const known0 = kept ? JSON.stringify([{ credentialId: id, spki }]) : "[]";
await s.start(
  kept
    ? `INSERT INTO users (id, role, name, state, createdAt) VALUES ('owner', 'owner', '管理员', 'active', '${at}');
       INSERT INTO passkeys VALUES ('${id}', 'owner', '${publicKey}', '${spki}', '${at}');`
    : undefined,
);
const keys = join(s.dir, "owner-keys.json");
writeFileSync(keys, known0);
s.ownerKeys = known0;
s.startEngine();
// One door for both: the stack tells the console from the strategies' pages by the name asked for.
// Its certificate is its own; Tailscale's is what the phone sees.
const serve = (): void => {
  net.serve(443, `https+insecure://127.0.0.1:${TLS}`);
  net.serve(8443, `https+insecure://127.0.0.1:${TLS}`);
};
serve();
const running: Running = {
  dir: s.dir,
  host: net.host,
  console: names.console,
  setupCode: s.setupCode,
};
writeFileSync(POINTER, JSON.stringify(running), { mode: 0o600 });
console.log(`On the phone, with Tailscale on: ${names.console}`);
if (kept) {
  // Filled as well, so that there is something to look at when he opens it.
  const filled = execFile(
    "bun",
    ["src/seed.ts"],
    { cwd: join(ROOT, "apps/e2e") },
    (failed, said, wrong) =>
      console.log(failed ? `not filled:\n${wrong.slice(-1500)}` : `filled:\n${said}`),
  );
  filled.unref();
  console.log("The owner is known: he signs in with the passkey his phone has.\n");
} else {
  console.log(`Setup code: ${s.setupCode}`);
  console.log(`After the setup, write the owner's public key to ${keys}\n`);
}

// The engine takes the owner's keys when it starts.
let known = known0;
let restarting = false;
watch(s.dir, (_, file) => {
  if (file !== "owner-keys.json" || !existsSync(keys)) return;
  const now = readFileSync(keys, "utf8").trim() || "[]";
  if (now === known) return;
  try {
    JSON.parse(now);
  } catch {
    return;
  }
  known = now;
  s.ownerKeys = now;
  // Nothing starts it a second time meanwhile.
  restarting = true;
  void s
    .kill("engine")
    .then(() => s.startEngine())
    .finally(() => (restarting = false));
  console.log("the engine starts again with the owner's keys");
});

// The phone comes in through a relay, where the hundreds of files of a page that is not built do not
// all arrive: so it is built, again each time, and the phone is reloaded by hand.
let building = false;
let again = false;
function build(): void {
  if (building) return void (again = true);
  building = true;
  const started = Date.now();
  const env = { ...process.env, VITE_PAGE_ORIGIN: names.pages };
  execFile("bun", ["run", "build"], { cwd: join(ROOT, "apps/console"), env }, (failed, _, said) => {
    const took = `${Date.now() - started} ms`;
    console.log(failed ? `the console did not build:\n${said.slice(-1500)}` : `built in ${took}`);
    building = false;
    if (again) {
      again = false;
      build();
    }
  });
}
let due: ReturnType<typeof setTimeout> | undefined;
for (const dir of ["apps/console/src", "packages", "contracts"])
  watch(join(ROOT, dir), { recursive: true }, (_, file) => {
    if (!file || /routeTree\.gen|node_modules|[/\\]dist[/\\]/.test(file)) return;
    clearTimeout(due);
    due = setTimeout(build, 300);
  });

// It is kept up for as long as it is used: a part of it that has ended by itself is started again,
// and so is Tailscale. It is not left standing: once nobody has opened it for a while it stops and
// signs this machine out of the owner's tailnet, whatever the tailnet's own time for a key is.
// Stopped by hand it stays signed in, so that the next one has the same name.
const IDLE_HOURS = 3;
async function stop(leave: boolean): Promise<void> {
  try {
    if (leave) net.leave();
  } catch (e) {
    console.log(`not signed out of the tailnet: ${String(e)}`);
  }
  await s.stop();
  process.exit();
}
let looking = false;
async function look(): Promise<void> {
  if (looking || restarting) return;
  looking = true;
  try {
    if (Date.now() - s.asked > IDLE_HOURS * 3_600_000) {
      console.log(`nobody opened it for ${IDLE_HOURS} hours: it stops`);
      return await stop(true);
    }
    const ended = s.revive();
    if (ended.length) console.log(`started again: ${ended.join(", ")}`);
    if (!net.on()) {
      console.log("Tailscale is not there: joining again");
      net = await join0();
      serve();
    }
  } catch (e) {
    console.log(`not kept up this time: ${String(e)}`);
  } finally {
    looking = false;
  }
}
setInterval(() => void look(), 15_000);
console.log(
  `It is kept up while it is used, and stops ${IDLE_HOURS} hours after it was last opened.`,
);
process.on("SIGINT", () => void stop(false));
process.on("SIGTERM", () => void stop(false));
