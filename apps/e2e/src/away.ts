// The whole of v3 on this machine under a name of its owner's choosing, for as long as he uses it:
// `bun run --filter @sunshine/e2e away <name> [kept.json]`.
//
// It is the stack of the drills, the Worker, the console and the engine as they are deployed with
// stand-ins for OKX and Telegram, and no data of the deployed platform. The drills reach it under
// names only this machine knows; here it goes by the name something else brings people to it under,
// a tunnel or a private network, which is none of its business. The console is `https://<name>`,
// strategies' own pages `https://<name>:8443`, and both come in at one door on this machine (`TLS`),
// told apart by the name asked for.
//
// With a file of what its owner set up before (`kept.ts`) it knows him from the start and fills
// itself. Without one it prints a setup code, and takes his public key from `owner-keys.json` in its
// directory. The console is built again whenever its source changes; a reload shows it. What of it
// ends by itself is started again, and it stops when nobody has opened it for a while.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keptFor, POINTER, type Running } from "./kept.ts";
import { Stack, TLS } from "./stack.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url).href);
const [host, file = null] = process.argv.slice(2);
if (!host) throw new Error("the name it goes by is missing");
const names = { rp: host, console: `https://${host}`, pages: `https://${host}:8443` };
const s = new Stack(names);
s.build();
// With what was kept of an earlier one the owner is known from the start: he signs in with the
// passkey he has, and sets nothing up.
const kept = keptFor(file, host);
const { id, publicKey, spki } = kept?.passkey ?? { id: "", publicKey: "", spki: "" };
const at = Date.now();
// The key as Better Auth keeps one: base64, of the base64url it is kept in for the next stack.
const stored = Buffer.from(publicKey, "base64url").toString("base64");
const known0 = kept ? JSON.stringify([{ credentialId: id, spki }]) : "[]";
await s.start(
  kept
    ? `INSERT INTO user (id, role, name, email, state, createdAt, updatedAt)
         VALUES ('owner', 'owner', '管理员', 'owner@sunshine.invalid', 'active', ${at}, ${at});
       INSERT INTO passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt)
         VALUES ('kept-${id}', '${stored}', 'owner', '${id}', 0, 'multiDevice', 1, '', ${at});`
    : undefined,
);
const keys = join(s.dir, "owner-keys.json");
writeFileSync(keys, known0);
s.ownerKeys = known0;
s.startEngine();
const running: Running = {
  ...{ dir: s.dir, host, console: names.console, setupCode: s.setupCode },
  ...{ door: `https://127.0.0.1:${TLS}`, kept: file },
};
writeFileSync(POINTER, JSON.stringify(running), { mode: 0o600 });
console.log(`It is ${names.console}, and answers at ${running.door} for that name and its :8443.`);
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
  console.log("The owner is known: he signs in with the passkey he has.\n");
} else {
  console.log(`Setup code: ${s.setupCode}`);
  console.log(`After the setup, write the owner's public key to ${keys}\n`);
}

// The engine takes the owner's keys when it starts.
let known = known0;
let restarting = false;
watch(s.dir, (_, changed) => {
  if (changed !== "owner-keys.json" || !existsSync(keys)) return;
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

// Built, and built again each time: what brings people here may be slow, and the hundreds of files
// of a page that is not built do not all arrive over a relay. The page is reloaded by hand.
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
  watch(join(ROOT, dir), { recursive: true }, (_, changed) => {
    if (!changed || /routeTree\.gen|node_modules|[/\\]dist[/\\]/.test(changed)) return;
    clearTimeout(due);
    due = setTimeout(build, 300);
  });

// It is kept up for as long as it is used: a part of it that has ended by itself is started again.
// It is not left standing: once nobody has opened it for a while it stops, and whoever brought
// people here sees it end.
const IDLE_HOURS = 3;
async function stop(): Promise<void> {
  await s.stop();
  process.exit();
}
function look(): void {
  if (restarting) return;
  if (Date.now() - s.asked > IDLE_HOURS * 3_600_000) {
    console.log(`nobody opened it for ${IDLE_HOURS} hours: it stops`);
    return void stop();
  }
  const ended = s.revive();
  if (ended.length) console.log(`started again: ${ended.join(", ")}`);
}
setInterval(look, 15_000);
console.log(
  `It is kept up while it is used, and stops ${IDLE_HOURS} hours after it was last opened.`,
);
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
