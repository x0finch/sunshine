// Fills a stack that runs away from the drills (`away.ts`), so that there is something to look at
// before its owner has done a day's work on it: `bun run --filter @sunshine/e2e seed`, once he has
// set it up and the engine knows his key.
//
// Everything goes the way it goes in earnest, through the Worker and the engine: a key is added,
// strategies are handed in and approved. Only who signs is software, a second passkey of the owner's
// that is made here and known to this stack alone. What only his signer can do is left to the signer:
// a trade key is locked with the signer's own passkey, so without one that was kept (`kept.ts`) the
// strategies that trade wait for him.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signerOf } from "@sunshine/capabilities/sign";
import { keyBinding, needsPasskey, type OwnerRequest } from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import { keysOf, manifestIn } from "@sunshine/strategy/package";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";
import { keptFor, running } from "./kept.ts";
import { example } from "./people.ts";
import { KEYS, WORKER } from "./stack.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url).href);
const at = running();
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

function d1(sql: string): Record<string, string>[] {
  const wrangler = join(ROOT, "apps/api/node_modules/.bin/wrangler");
  const kept = ["--local", "--persist-to", join(at.dir, "d1"), "--json", "--command", sql];
  const out = execFileSync(wrangler, ["d1", "execute", "sunshine", ...kept], {
    cwd: join(ROOT, "apps/api"),
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  return (JSON.parse(out) as { results: Record<string, string>[] }[])[0]!.results;
}

// A passkey of the owner's in software: the Worker takes its sign-in, the engine its signature.
const soft = await SoftPasskey.create(at.host, at.console);
const [owner] = d1("SELECT id FROM user WHERE role = 'owner'");
if (!owner) throw new Error("nobody has set it up yet: the owner does that first");
const spki = await soft.spki();
const cose = Buffer.from(await soft.cose()).toString("base64");
d1(`INSERT INTO passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt)
    VALUES ('seed-${soft.id}', '${cose}', '${owner.id}', '${soft.id}', 0, 'multiDevice', 1, '', ${Date.now()})`);
const keysFile = join(at.dir, "owner-keys.json");
const known = JSON.parse(readFileSync(keysFile, "utf8")) as object[];
if (!known.length) throw new Error(`the engine does not know the owner's key yet: ${keysFile}`);
writeFileSync(keysFile, JSON.stringify([...known, { credentialId: soft.id, spki }]));

const call = (path: string, init: RequestInit = {}, more: Record<string, string> = {}) =>
  fetch(WORKER + path, {
    ...init,
    headers: { origin: at.console, "content-type": "application/json", ...more },
  });
const post = (value: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(value) });
/** What an answer has the browser keep, as the browser sends it back. */
const cookieOf = (answer: Response): string =>
  answer.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((c) => !c.endsWith("="))
    .join("; ");
const asked = await call("/api/session/challenge", post({}));
const { challenge } = (await asked.json()) as { challenge: string };
// What was asked is kept by the browser, and comes back with the answer.
const answered = post(await soft.assert(challenge));
const signedIn = await call("/api/session", answered, { cookie: cookieOf(asked) });
if (signedIn.status !== 200) throw new Error(`sign-in: ${await signedIn.text()}`);
const cookie = cookieOf(signedIn);
async function get<T>(path: string): Promise<T> {
  const answer = await call(path, {}, { cookie });
  return (await answer.json()) as T;
}

interface Done {
  state: string;
  answer: string;
  secret?: string;
}
/** Asks as the owner, and waits for what the engine made of it. */
async function ask(
  request: OwnerRequest,
  sealed: unknown = null,
  locked: unknown = null,
): Promise<Done> {
  const assertion = needsPasskey(request.kind) ? await soft.sign(request) : null;
  const body = post({ request, assertion, sealed, locked });
  // The engine that just started again with this passkey may not be there yet.
  let done: Done = { state: "waiting", answer: "" };
  for (let tries = 0; tries < 20; tries++) {
    const taken = await call("/api/requests", body, { cookie });
    done = (await taken.json()) as Done;
    if (taken.status === 200) break;
    await wait(1000);
  }
  for (let i = 0; i < 120 && done.state === "waiting"; i++) {
    await wait(500);
    done = await get<Done>(`/api/requests/${request.id}`);
  }
  console.log(`${request.kind} ${request.target}: ${done.state} ${done.answer ?? ""}`);
  return done;
}
const soon = () => new Date(Date.now() + 100_000).toISOString();
const made = (kind: string, target: string, more: object = {}) =>
  ({ id: crypto.randomUUID(), kind, target, expiresAt: soon(), ...more }) as OwnerRequest;

// The key the engine reads the account with: sealed for the engine, as the signer seals one.
interface Library {
  sealKey: string;
  keys: { id: string; secret: string; state: string; name: string }[];
}
const library = async (): Promise<Library> => get<Library>("/api/keys");
const keyOf = async (secret: string) => (await library()).keys.find((k) => k.secret === secret);
const reading = () => keyOf("read");
const okx = signerOf("okx")!;
/** A key of the stand-in's as it is typed, by the names its fields have. */
const typedAs = (role: keyof typeof KEYS, secret: string) => {
  const typed: Record<string, string> = KEYS[role];
  const { fields } = okx.secrets[secret]!;
  return Object.fromEntries(fields.map((f) => [f.name, typed[f.label]!]));
};
type AddKey = Extract<OwnerRequest, { kind: "addKey" }>;
const adding = (id: string, name: string, secret: string): AddKey => {
  const more = { name, capability: "okx", secret, signedAt: new Date().toISOString() };
  return made("addKey", id, more) as AddKey;
};
let sealKey = "";
for (let i = 0; i < 60 && !sealKey; i++) {
  sealKey = (await library()).sealKey;
  if (!sealKey) await wait(500);
}
if (!(await reading())) {
  const request = adding(crypto.randomUUID(), "日常查询", "read");
  await ask(request, await seal(sealKey, typedAs("只读", "read"), await keyBinding(request)));
  for (let i = 0; i < 60 && (await reading())?.state !== "usable"; i++) await wait(500);
}
const read = (await reading())!;
console.log(`keys: ${read.name} ${read.state}`);

// The trade key the signer locked before: the engine is told of it as the signer tells it, with one
// question to the exchange signed, and the signer finds what it locked under the same id. Only that
// passkey opens it; here the key is the stand-in's, which is spelled out for everyone.
const kept = keptFor(at.kept, at.host);
if (kept?.trade && !(await keyOf("trade"))) {
  const request = adding(kept.trade.id, kept.trade.name, "trade");
  const key = typedAs("交易", "trade");
  const told = await okx.signQuery(okx.buildKeyInfoQuery(), key as never, request.signedAt);
  await ask(request, await seal(sealKey, told, await keyBinding(request)), kept.trade.locked);
  for (let i = 0; i < 60 && (await keyOf("trade"))?.state !== "usable"; i++) await wait(500);
}
const trade = await keyOf("trade");

// The agent, and what it hands in: the examples the engine's own tests run.
const agent = await ask(made("addAgent", `claude-${soft.id.slice(0, 4)}`));
if (!agent.secret) throw new Error("no credential for the agent");
async function submit(files: Record<string, string>, note: string): Promise<string> {
  const params = { name: "submit_package", arguments: { files, note } };
  const answer = await call("/mcp", post({ jsonrpc: "2.0", id: 1, method: "tools/call", params }), {
    authorization: `Bearer ${agent.secret}`,
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  });
  const text = await answer.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  const said = JSON.parse(line ? line.slice(6) : text) as {
    result?: { content: { text: string }[] };
    error?: { message: string };
  };
  return said.result ? said.result.content[0]!.text : `error: ${said.error?.message}`;
}
const NOTES: Record<string, string> = {
  "vol-watch": "盯着波动率，高过设定值就提醒",
  "idea-desk": "读行情，给出期权上的想法",
  "call-buyer": "波动率低时买看涨期权",
  "sma-strike": "每天按 30 天均线卖一张期权",
};
for (const [name, note] of Object.entries(NOTES)) {
  const files = example(name);
  const said = await submit(files, note);
  if (!said.startsWith("{")) {
    console.log(`${name}: ${said.slice(0, 200)}`);
    continue;
  }
  const { version, state } = JSON.parse(said) as { version: string; state: string };
  if (state !== "submitted") continue;
  const needs = keysOf(manifestIn(JSON.parse(files["manifest.json"]!)));
  // A trade key is locked by the signer alone: without one that was kept, these wait for the owner.
  if (needs.includes("trade") && trade?.state !== "usable") {
    console.log(`${version} waits for the owner: it needs a key only the signer can lock`);
    continue;
  }
  const page = await get<{ version: { hash: string } }>(
    `/api/versions/${encodeURIComponent(version)}`,
  );
  const has: Record<string, string | undefined> = { read: read.id, trade: trade?.id };
  const keys = Object.fromEntries(needs.map((secret) => [secret, has[secret]!]));
  await ask(made("approve", version, { hash: page.version.hash, keys }));
}
