// The engine as it runs, between a stand-in for OKX and one for the frontend. The owner's phone is
// played by its keys: a passkey, the trade key and the seal.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { hashOf, hex, type Bytes } from "@sunshine/shared/bytes";
import { engineCredential } from "@sunshine/shared/credential";
import { LINE } from "@sunshine/shared/link";
import { SESSION_PATH } from "../src/pass.ts";
import { signerOf, SIGNERS, type ExchangeKey } from "@sunshine/capabilities/sign";
import { CAPABILITIES } from "@sunshine/capabilities/tools";
import { keysOf, manifestIn } from "@sunshine/strategy/package";
import type { StoredThing, SyncBody } from "@sunshine/shared/records";
import { keyBinding, type Assertion, type Sealed } from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import { Engine } from "../src/app.ts";
import { jwkOf } from "../src/keys/seal.ts";
import { Config, PACE } from "../src/config.ts";
import type { Package } from "../src/store/store.ts";
import { iso } from "../src/util.ts";
import type { Http, Resolve } from "../src/door.ts";
import { scene as counted } from "./made.ts";
import { expiries, Okx, READ, TRADE } from "./okx.ts";

const PACKAGES = join(import.meta.dirname, "../packages");
export const RP = "sunshine.test";
export const ORIGIN = "https://console.sunshine.test";
type Json = Record<string, any>;
export type Files = Record<string, string>;
const OKX = SIGNERS.okx;
/** A site outside, and an address the internet could have for it. */
const SITE = "example.com";
const SITE_AT = "93.184.215.14";

/** A trader that does what its buttons say, so a test decides when it proposes. */
const TRADER = `
import { inspect } from "node:util";
const born = Math.random();
export const initial = { status: "flat", starts: 0, ended: [], funds: 0.02, asked: null };
const does = {
  async start(state, action, ctx) {
    if (state.asked) await ctx.okx.followOrder({ orderId: state.asked });
  },
  tick(state) {
    if (state.born !== born) Object.assign(state, { born, starts: state.starts + 1 });
  },
  orderEnded(state, { order }) {
    state.ended.push([order.id, order.result]);
    if (order.id === state.asked) state.asked = null;
    if (order.result === "filled") state.status = order.kind === "open" ? "holding" : "flat";
  },
  async buy(state, action, ctx) {
    const { orderId } = await ctx.okx.proposeOrder({ kind: "open", order: order(action), why: "测试", minutes: 10 });
    state.asked = orderId;
  },
  async sell(state, action, ctx) {
    const { orderId } = await ctx.okx.proposeOrder({ kind: "close", order: order(action), why: "测试", minutes: 10 });
    state.asked = orderId;
  },
  exit: () => process.exit(3),
  hang() { for (;;); },
  raise(state) {
    state.never = true;
    throw new Error("坏了");
  },
  earn(state, { made }) { state.funds = 0.02 + made; },
  async run(state, { message }, ctx) {
    const run = new Function("ctx", "load", "return (async () => (" + message.code + "))()");
    try {
      ctx.log(inspect(await run(ctx, (it) => import(it))));
    } catch (e) {
      ctx.log(e.name + ": " + (e.code ?? "") + " " + e.message);
    }
  },
};
const order = ({ type, size }) =>
  ({ instrument: INSTRUMENT, side: type, size: String(size), price: "0.05" });
export const reducer = async (state, action, ctx) => {
  await does[action.type]?.(state, action, ctx);
};
`;
export const INSTRUMENT = `BTC-USD-${expiries()[2]}-100000-C`;

/** The lines of a manifest that approve these tools of OKX. */
export const okx = (...tools: string[]): Json[] =>
  tools.map((tool) => ({ tool: `okx.${tool}`, why: "试单" }));

/** `access` is the tools it has of OKX, `params` what of its state the owner changes. */
export function trader({
  code = "",
  access = ["readMarket", "proposeOrder", "followOrder"],
  params = { size: { label: "大小", default: 1, options: [1, 2, 3] } },
}: Json = {}): Files {
  const input = { size: { label: "数量", default: 1, min: 1, max: 5, step: 1 } };
  const plain = ["exit", "hang", "raise"].map((n) => [n, { label: n }]);
  const manifest = {
    ...{ id: "trader", name: "试单" },
    use: okx(...access),
    state: {
      ...Object.fromEntries(
        Object.entries(params as Json).map(([k, p]) => [k, { ...p, edit: "owner" }]),
      ),
      funds: { label: "资金", unit: "BTC", history: true, overview: true },
    },
    actions: {
      tick: { every: "1s" },
      buy: { label: "buy", input },
      sell: { label: "sell", input },
      ...Object.fromEntries(plain),
      earn: { label: "earn", input: { made: { label: "赚了", default: 0, min: -1, max: 1 } } },
      run: { from: "agent" },
    },
  };
  return {
    "strategy.ts": `// @ts-nocheck\nconst INSTRUMENT = "${INSTRUMENT}";\n${TRADER}${code}`,
    "manifest.json": JSON.stringify(manifest),
    "page.html": "<p>试单</p>",
  };
}

/** A reducer that does what its buttons say. `on` adds to what it does by the action. */
const DOER = `
const born = Math.random();
export const initial = { seen: [], funds: 0.02, note: "刚开始" };
const order = (side, size) => ({ instrument: INSTRUMENT, side, size, price: "0.05" });
const does = {
  tick(state) { state.ticks = (state.ticks ?? 0) + 1; state.born = born; },
  async buy(state, action, ctx) { await ctx.okx.proposeOrder({ kind: "open", order: order("buy", String(action.size)), why: "测试", minutes: 10 }); },
  async sell(state, action, ctx) { await ctx.okx.proposeOrder({ kind: "close", order: order("sell", "1"), why: "测试", minutes: 10 }); },
  orderEnded(state, { order }) { state.seen.push([order.id, order.kind, order.result]); },
  set(state, { changed }) { state.seen.push(["set", ...changed, state.size]); },
  idea(state, { from, message }) { state.seen.push([from, message.text]); },
  exit() { process.exit(3); },
  async look(state, action, ctx) {
    try { ctx.log("got " + JSON.stringify(await look(state, ctx))); }
    catch (e) { ctx.log("refused " + e.message); }
  },
};
const look = async (state, ctx) => LOOK;
export async function reducer(state, action, ctx) { await (on[action.type] ?? does[action.type])?.(state, action, ctx); }
`;
export function doer({
  on = "{}",
  look = "0",
  code = "",
  page = "<p>页面</p>",
  ...changes
}: Json = {}): Files {
  const manifest = {
    ...{ id: "trader", name: "试单" },
    use: okx("readMarket", "readAccount", "proposeOrder"),
    state: {
      size: { label: "大小", default: 1, options: [1, 2, 3], edit: "owner" },
      funds: { label: "权益", unit: "BTC", history: true, overview: true },
      note: { label: "现状", overview: true },
    },
    actions: {
      tick: { every: "1s" },
      buy: { label: "买", input: { size: { label: "数量", default: 1, min: 1, max: 5, step: 1 } } },
      sell: { label: "卖", danger: true },
      look: { label: "看" },
      exit: { label: "退出" },
      idea: { from: "agent" },
    },
    ...changes,
  };
  return {
    "strategy.ts": `// @ts-nocheck\nconst INSTRUMENT = "${INSTRUMENT}";\n${DOER.replace("LOOK", () => look)}const on = ${on};\n${code}`,
    "manifest.json": JSON.stringify(manifest),
    "page.html": page,
  };
}

const read = (dir: string): Files =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((f) => ["strategy.ts", "manifest.json", "page.html", "samples.json"].includes(f))
      .map((f) => [f, readFileSync(join(dir, f), "utf8")]),
  );
export const folder = (name: string): Files => read(join(PACKAGES, name));
interface Upload {
  rev: number;
  kind: string;
  data: Json;
}

/** The session the frontend of the scenes gives the engine. */
export const SESSION = "engine-session-0000000000000000";
/** What the engine talks to: it hands over what waits and keeps what it is told. */
class Frontend {
  down = false;
  /** How often the engine called. */
  calls = 0;
  /** How often it showed its credential for a session. */
  sessions = 0;
  /** The next call is turned away as one whose session is over. */
  over = false;
  /** It is the frontend of before sessions. */
  old = false;
  /** The next answers are lost after the frontend stored what came. */
  lose = 0;
  requests: Json[] = [];
  packages: Package[] = [];
  uploads = new Map<number, Upload>();
  readonly #records = new Map<string, Upload>();
  /** The number of the engine that started last; only its calls are taken. */
  generation = 0;
  /** Whether what an engine kept on its own disk came over. */
  imported = false;
  /** What the engine keeps here, by `machine/id`, the latest of each. */
  readonly kept = new Map<string, { thing: StoredThing; rev: number }>();
  /** To which engine each request was handed, by its number. */
  readonly #handed = new Map<string, number>();
  authorized = true;
  url = "";
  port = 0;
  readonly #hold: { on: boolean; held: boolean } = { on: false, held: false };
  readonly #server: Server = createServer((q, r) => {
    // It has no line to give: the engine asks by itself, as these scenes expect.
    if (q.url === LINE.path) return void r.writeHead(426).end();
    // For its credential the engine is given a session, which its calls come with.
    if (q.url === SESSION_PATH) {
      this.sessions += 1;
      // One from before sessions has none to give, and takes the credential itself.
      if (this.old) return void r.writeHead(404).end();
      const known = q.headers.authorization === `Bearer ${engineCredential("engine-token")}`;
      if (!known || this.down) return void r.writeHead(known ? 503 : 403).end();
      return void r.end(JSON.stringify({ token: SESSION }));
    }
    void (async () => {
      const raw = await text(q);
      if (this.#hold.on) {
        // Nothing of it is stored, and it is never answered.
        this.#hold.held = true;
        return;
      }
      const url = new URL(q.url ?? "/", "http://frontend");
      const syncs = url.pathname === "/engine/sync";
      if (syncs) this.calls += 1;
      const comesWith = this.old ? engineCredential("engine-token") : SESSION;
      this.authorized &&= q.headers.authorization === `Bearer ${comesWith}`;
      if (this.over) {
        // Its session is over: it has to show its credential again.
        this.over = false;
        return void r.writeHead(401).end();
      }
      if (this.down) return void r.writeHead(503).end();
      const given = (raw ? JSON.parse(raw) : {}) as Json;
      // Of an engine another started after, nothing is taken.
      const own = (given.generation ?? 0) === this.generation;
      if ((syncs || url.pathname.startsWith("/engine/bring")) && !own)
        return void r.writeHead(409).end();
      const answer = this.#answer(url, given);
      if (answer === undefined) return void r.writeHead(404).end();
      if (syncs && this.lose > 0) {
        this.lose--;
        return void q.socket.destroy();
      }
      r.end(JSON.stringify(answer));
    })();
  });

  async up(): Promise<void> {
    await new Promise<void>((done) => this.#server.listen(0, "127.0.0.1", done));
    this.port = (this.#server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${this.port}`;
  }
  close(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }
  /** From here on a call reaches it and gets lost before anything of it is stored. */
  hold(on: boolean): void {
    this.#hold.on = on;
    if (!on) this.#server.closeAllConnections();
  }
  get held(): boolean {
    return this.#hold.held;
  }

  /** What the frontend answers to a call of the engine's; undefined for one it does not know. */
  #answer(url: URL, given: Json): unknown {
    const q = (name: string) => url.searchParams.get(name) ?? "";
    switch (url.pathname) {
      case "/engine/sync":
        return this.#sync(given as SyncBody);
      case "/engine/begin":
        return this.#begin();
      case "/engine/things":
        return { things: [...this.kept.values()].map((k) => k.thing), next: "" };
      case "/engine/packages":
        return this.packages
          .filter((p) => p.seq > Number(q("after")) && this.kept.has(`packageVersion/${p.id}`))
          .slice(0, 20);
      case "/engine/points":
        this.pointsAsked += 1;
        {
          // A page of points, the newest first, and a mark where the next starts.
          const before = q("before").replace(/^at:/, "");
          const newestFirst = this.points
            .filter(
              (p) => p.strategy === q("strategy") && p.name === q("name") && p.at >= q("since"),
            )
            .filter((p) => !before || p.at < before)
            .map((p): [string, unknown] => [p.at, p.value])
            .reverse();
          const page = newestFirst.slice(0, Math.min(500, Number(q("most"))));
          const more = page.length < newestFirst.length;
          return { points: page, next: more ? `at:${page.at(-1)![0]}` : null };
        }
      case "/engine/bring":
        for (const t of (given.things ?? []) as StoredThing[]) {
          const spoilt = this.spoil && t.machine === "exchangeKey";
          const thing = spoilt ? { ...t, state: "dead" } : t;
          this.kept.set(`${t.machine}/${t.id}`, { thing, rev: 0 });
        }
        return {};
      case "/engine/brought":
        this.imported = true;
        return {};
      default:
        return undefined;
    }
  }

  /** What it is brought over from a disk is spoilt on the way: one thing is not as it was. */
  spoil = false;
  /** Has this request be one that was handed to an engine before the one that runs. */
  handBefore(id: string): void {
    this.#handed.set(id, this.generation - 1);
  }
  /** How often the engine read the course of a figure. */
  pointsAsked = 0;
  /** Requests whose deadline passed: no longer handed, and answered no more. */
  readonly late = new Set<string>();

  /** Changes what is kept of a thing, as an engine of another time may have left it. */
  edit(machine: string, id: string, change: (data: Json) => void): void {
    const kept = this.kept.get(`${machine}/${id}`);
    if (!kept) throw new Error(`nothing kept of ${machine} ${id}`);
    change(kept.thing.data as Json);
  }

  /** The points of figures the engine said, as they are kept: sent a minute at a time. */
  get points(): { strategy: string; name: string; at: string; value: number }[] {
    const dropped = (strategy: string, rev: number) =>
      [...this.uploads.values()].some(
        (u) => u.kind === "dropPoints" && u.data.strategy === strategy && u.rev > rev,
      );
    const out = new Map<string, Json>();
    for (const u of [...this.uploads.values()].sort((a, b) => a.rev - b.rev))
      if (u.kind === "points" && !dropped(u.data.strategy, u.rev))
        for (const [at, value] of u.data.points as [string, number][])
          out.set(`${u.data.strategy}/${u.data.name}/${at}`, { ...u.data, at, value });
    return [...out.values()].sort((a, b) => (a.at < b.at ? -1 : 1)) as never;
  }

  #begin(): Json {
    this.generation += 1;
    const answered = new Set(this.of("answer").map((a) => a.id));
    const numbers = (ids: string[]) => Math.max(0, ...ids.map(Number).filter(Number.isFinite));
    const things = [...this.kept.values()].map((k) => k.thing);
    const history = this.of("transition")
      .filter((t) => t.machine === "packageVersion")
      .sort((a, b) => (a.id === b.id ? a.seq - b.seq : a.id < b.id ? -1 : 1))
      .map((t) => ({ id: t.id, event: t.event, to: t.to }));
    return {
      generation: this.generation,
      imported: this.imported,
      counters: {
        order: numbers(things.filter((t) => t.machine === "order").map((t) => t.id)),
        notice: numbers(this.of("notice").map((n) => String(n.id).slice(1))),
        package: Math.max(
          0,
          ...this.packages.filter((p) => this.kept.has(`packageVersion/${p.id}`)).map((p) => p.seq),
        ),
      },
      history,
      handed: this.requests
        .filter((r) => r.request.kind === "signOrder" && !answered.has(r.request.id))
        .filter((r) => (this.#handed.get(r.request.id) ?? this.generation) < this.generation)
        .map((r) => ({ request: r.request, assertion: r.assertion, sealed: null })),
    };
  }

  #sync(body: SyncBody): Json {
    for (const u of body.uploads as Upload[]) {
      this.uploads.set(u.rev, u);
      const key = `${u.kind} ${u.data.id ?? ""}`;
      if (u.rev >= (this.#records.get(key)?.rev ?? 0)) this.#records.set(key, u);
      if (u.kind !== "thing" || u.rev < (this.kept.get(u.data.id)?.rev ?? 0)) continue;
      const at = u.data.id.indexOf("/");
      const thing = {
        machine: u.data.id.slice(0, at),
        id: u.data.id.slice(at + 1),
        state: u.data.state,
        steps: u.data.steps ?? 0,
        data: u.data.data,
      };
      if (u.data.gone) this.kept.delete(u.data.id);
      else this.kept.set(u.data.id, { thing, rev: u.rev });
    }
    const answered = new Set(this.of("answer").map((a) => a.id));
    const requests = this.requests
      .filter((r) => !answered.has(r.request.id) && !this.late.has(r.request.id))
      .map((r) => {
        const handed = this.#handed.get(r.request.id);
        this.#handed.set(r.request.id, this.generation);
        return { ...r, before: handed !== undefined && handed < this.generation };
      });
    return {
      now: iso(new Date()),
      requests,
      packages: this.packages.filter((p) => p.seq > body.after).slice(0, 5),
    };
  }

  of(kind: string): Json[] {
    return [...this.uploads.values()]
      .filter((u) => u.kind === kind)
      .sort((a, b) => a.rev - b.rev)
      .map((u) => u.data);
  }
  /** What the owner is told. */
  get said(): string[] {
    return this.of("notice").map(({ message: m }) =>
      [
        `${m.of} ${m.what}`.trim(),
        ...m.lines,
        ...(m.quote ? [m.quote.text] : []),
        m.open?.path ?? "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  get log(): string[] {
    return this.of("log").map((x) => x.text);
  }
  ids(kind: string): string[] {
    return [...this.#records.values()].filter((u) => u.kind === kind).map((u) => u.data.id);
  }
  /** Undefined until it was told of it. */
  find(kind: string, id: string): Json | undefined {
    return this.#records.get(`${kind} ${id}`)?.data;
  }
  record(kind: string, id: string): Json {
    const found = this.find(kind, id);
    if (!found) throw new Error(`no ${kind} ${id}`);
    return found;
  }
}

const OLD_SCHEMA = `
CREATE TABLE IF NOT EXISTS things (
  machine TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (machine, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS things_state ON things (machine, state);
CREATE TABLE IF NOT EXISTS history (
  machine TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
  fromState TEXT NOT NULL, toState TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (machine, id, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS packages (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, package TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  rev INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, kind TEXT NOT NULL,
  id TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_id ON outbox (kind, id);
CREATE TABLE IF NOT EXISTS points (
  strategy TEXT NOT NULL, field TEXT NOT NULL, at TEXT NOT NULL, value REAL NOT NULL,
  PRIMARY KEY (strategy, field, at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

/** Those that need no passkey: they only stop something. */
const PLAIN = ["rejectOrder", "rejectVersion", "ban", "stop", "rename", "removeKey"];

export class Stage {
  readonly okx = new Okx();
  readonly front = new Frontend();
  config!: Config;
  #engine: Engine | null = null;
  /** The library's keys a strategy approved here gets. */
  keys: Record<string, string> = {};
  #shift = 0;
  readonly #passkey: KeyObject;
  readonly #credential = randomBytes(16).toString("base64url");
  readonly #spki: string;

  constructor() {
    const made = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#passkey = made.privateKey;
    this.#spki = made.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  }

  async set({ dir, pace, ...changes }: Json & { dir: string }): Promise<this> {
    await Promise.all([this.okx.up(), this.front.up()]);
    for (const origin of CAPABILITIES.okx.origins) this.standIns[origin] = this.okx.url;
    this.standIns[SITE] = this.okx.url;
    const { heartbeat, ...config } = changes;
    this.config = new Config({
      data: join(dir, "engine"),
      url: this.front.url,
      token: "engine-token",
      owner: [{ credentialId: this.#credential, spki: this.#spki }],
      rpId: RP,
      origin: ORIGIN,
      trading: true,
      heartbeatUrl: heartbeat ? `${this.okx.url}/beat` : "",
      pace: { ...PACE, sync: 0.1, poll: 0.5, figures: 0, retry: 0.2, ...pace },
      ...config,
    });
    return this;
  }

  get engine(): Engine {
    return this.#engine!;
  }
  /** How many seconds everyone's clock is ahead. */
  get shift(): number {
    return this.#shift;
  }
  set shift(seconds: number) {
    this.#shift = seconds;
    this.okx.ahead = seconds * 1000;
  }
  /** What stands in for the outside world here: for an origin of a capability, or for a site by its
   * name. The engine knows of none: it asks for the real address, and this answers it. */
  readonly standIns: Record<string, string> = {};
  /** As `fetch`, with the stand-ins where they are. */
  readonly reach: Http = (url, init) => {
    const { origin, host } = new URL(url);
    const named = new Headers(init?.headers as HeadersInit | undefined).get("host") ?? host;
    const at = this.standIns[origin] ?? this.standIns[named];
    return fetch(at === undefined ? url : at + url.slice(origin.length), init);
  };
  /** How the engine reaches out, and what a name leads to. */
  http: Http = this.reach;
  /** From the next start on, does this with an order on its way to OKX; `go` lets it through. */
  onOrder(work: (go: () => Promise<Response>) => Promise<Response>): void {
    this.http = (url, init) => {
      const go = (): Promise<Response> => this.reach(url, init);
      return String(url).endsWith("/api/v5/trade/order") && init?.method === "POST"
        ? work(go)
        : go();
    };
  }
  find: Resolve = (host) =>
    host === SITE ? Promise.resolve([SITE_AT]) : Promise.reject(new Error(`no address of ${host}`));
  now = (): Date => new Date(Date.now() + this.#shift * 1000);
  later(seconds: number): string {
    return iso(new Date(this.now().getTime() + seconds * 1000));
  }

  // The engine's life.

  async up(): Promise<void> {
    const find: Resolve = (host) => this.find(host);
    // Confining takes root; the test of the confinement itself always has it.
    const confined = process.getuid!() === 0;
    this.#engine = new Engine(this.config, this.http, this.now, find, confined);
    await this.#engine.run();
  }
  /** Ends the engine as a power cut would: nothing is said to anyone, storage as it is. */
  crash(): Promise<void> {
    return this.engine.close();
  }
  async close(): Promise<void> {
    await this.#engine?.close();
    this.okx.close();
    this.front.close();
  }

  async until<T>(what: () => T, seconds = 20): Promise<NonNullable<T>> {
    const end = performance.now() + seconds * 1000;
    for (;;) {
      const value = what();
      if (value) return value;
      if (performance.now() > end)
        throw new Error(`did not happen in ${seconds}s: ${String(what)}`);
      await Bun.sleep(30);
    }
  }

  /** Has it all be as an engine of before this one kept it: on its own disk, with a key of its own in
   * `seal.key`, and nothing at the frontend but what it told. The engine started next brings it over. */
  toOldDisk(): void {
    const db = new Database(join(this.config.data, "engine.db"));
    db.exec(OLD_SCHEMA);
    for (const { thing: t } of this.front.kept.values())
      db.query("INSERT INTO things VALUES (?, ?, ?, ?)").run(
        t.machine,
        t.id,
        t.state,
        JSON.stringify(t.data),
      );
    for (const t of this.front.of("transition"))
      db.query("INSERT OR IGNORE INTO history VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        ...[t.machine, t.id, t.seq, t.event, t.from, t.to, t.at],
      );
    for (const p of this.front.packages)
      db.query("INSERT INTO packages VALUES (?, ?, ?, ?)").run(
        p.seq,
        p.id,
        p.package,
        JSON.stringify(p),
      );
    for (const p of this.front.points)
      db.query("INSERT OR IGNORE INTO points VALUES (?, ?, ?, ?)").run(
        p.strategy,
        p.name,
        p.at,
        p.value,
      );
    db.close();
    const pem = createPrivateKey({ key: jwkOf(this.config.token), format: "jwk" });
    writeFileSync(join(this.config.data, "seal.key"), pem.export({ type: "pkcs8", format: "pem" }));
    this.front.kept.clear();
    this.front.imported = false;
  }

  /** Ends the engine and starts it again, until the trader is there anew. */
  async restart(): Promise<void> {
    const { starts } = this.trader.report;
    await this.crash();
    await this.up();
    await this.until(() => this.trader.report.starts > starts);
  }

  // The agent.

  async submit(files: Files, base = ""): Promise<string> {
    const name = (JSON.parse(files["manifest.json"]!) as { id: string }).id;
    const n = 1 + this.front.packages.filter((p) => p.package === name).length;
    const id = `${name}@${n}`;
    this.front.packages.push({
      ...{ seq: this.front.packages.length + 1, id, package: name, n, base, files },
      ...{ hash: hex(await hashOf(files)), author: "claude", note: "测试" },
      createdAt: iso(this.now()),
    } as Package);
    return id;
  }

  // The owner.

  async passkey(request: Json, origin = ORIGIN): Promise<Assertion> {
    const sha = (data: string | Buffer): Buffer => createHash("sha256").update(data).digest();
    const auth = Buffer.concat([sha(RP), Buffer.from([5, 0, 0, 0, 0])]);
    const challenge = Buffer.from(await hashOf(request)).toString("base64url");
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
    return {
      credentialId: this.#credential,
      authenticatorData: auth.toString("base64url"),
      clientDataJson: client.toString("base64url"),
      signature: sign("sha256", Buffer.concat([auth, sha(client)]), this.#passkey).toString(
        "base64url",
      ),
    };
  }

  request(kind: string, target: string, more: Json = {}): Json {
    return { id: crypto.randomUUID(), kind, target, expiresAt: this.later(100), ...more };
  }
  async ask(kind: string, target: string, more: Json = {}): Promise<Json> {
    const r = this.request(kind, target, more);
    return this.send(r, PLAIN.includes(kind) ? null : await this.passkey(r));
  }
  command(name: string, value: unknown = null, target = "trader"): Promise<Json> {
    return this.ask("command", target, { name, value });
  }
  /** A command to the trader, without waiting for what comes of it. */
  async askAndGo(name: string, value: Json | null = null): Promise<void> {
    const request = this.request("command", "trader", { name, value });
    this.front.requests.push({ request, assertion: await this.passkey(request), sealed: null });
  }
  send(request: Json, assertion: unknown, sealed: unknown = null): Promise<Json> {
    this.front.requests.push({ request, assertion, sealed });
    return this.answer(request.id as string);
  }
  answer(id: string): Promise<Json> {
    return this.until(() => this.front.of("answer").find((a) => a.id === id));
  }

  async approve(version: string, kind = "approve"): Promise<Json> {
    await this.until(() => this.front.find("version", version));
    const { hash, files } = this.front.packages.find((p) => p.id === version)!;
    if (kind === "rollBack") return this.ask(kind, version, { hash });
    const said = JSON.parse(files["manifest.json"]!) as Json;
    // What it could not read has none to pick.
    const secrets = "use" in said ? keysOf(manifestIn(said)) : [];
    const chosen = Object.entries(this.keys).filter(([secret]) => secrets.includes(secret));
    const keys = Object.fromEntries(chosen);
    return this.ask(kind, version, { hash, keys });
  }

  /** What the console does with a key typed in: one the engine signs with is sealed to it, of one the
   * owner signs with only one signed question. Returns its entry and the answer. */
  async addKey(
    secret: string,
    key: ExchangeKey = secret === "trade" ? TRADE : READ,
    name: string = secret,
    capability = "okx",
  ): Promise<[id: string, answer: Json]> {
    const at = iso(this.now());
    const id = crypto.randomUUID();
    const r = this.request("addKey", id, { name, secret, capability, signedAt: at });
    const signer = signerOf(capability)!;
    const manual = signer.secrets[secret]!.signing === "manual";
    const value = manual ? await signer.signQuery(signer.buildKeyInfoQuery(), key, at) : key;
    const bound = await keyBinding({ target: id, secret, capability });
    const sealed = await this.seal(value, bound);
    return [id, await this.send(r, await this.passkey(r), sealed)];
  }

  /** What the console does to use a trade key once: one signed question, sealed to the engine. */
  async useKey(id: string, key: ExchangeKey = TRADE): Promise<Json> {
    const at = iso(this.now());
    const r = this.request("useKey", id, { signedAt: at });
    const signed = await OKX.signQuery(OKX.buildKeyInfoQuery(), key, at);
    const bound = await keyBinding({ target: id, secret: "trade", capability: "okx" });
    return this.send(r, await this.passkey(r), await this.seal(signed, bound));
  }

  async seal(value: unknown, bound: Bytes): Promise<Sealed> {
    const engine = await this.until(() => this.front.find("engine", ""));
    return seal(engine.sealKey as string, value, bound);
  }

  /** What the phone makes of an order: it signs exactly what it shows. */
  async signature(
    order: Json,
    { tamper = () => {}, key = TRADE }: { tamper?: (shown: Json) => void; key?: ExchangeKey } = {},
  ): Promise<[request: Json, assertion: Assertion, sealed: Sealed]> {
    const shown = structuredClone(order.shown) as Json;
    tamper(shown);
    const at = iso(this.now());
    const content = await hashOf(shown);
    const sealed = await this.seal(
      await signerOf(shown.capability)!.signOrder(shown.request, key, at),
      content,
    );
    const r = this.request("signOrder", order.id, { hash: hex(content), signedAt: at });
    return [r, await this.passkey(r), sealed];
  }
  async sign(order: Json, key?: ExchangeKey): Promise<Json> {
    return this.send(...(await this.signature(order, { key })));
  }

  // Shorthands.

  /** The newest order, once it is in this state. */
  async order(state: string, seconds = 20): Promise<Json> {
    return this.until(() => {
      const newest = this.front.ids("order").sort((a, b) => Number(b) - Number(a))[0];
      const o = newest && this.front.record("order", newest);
      return o && o.state === state ? o : null;
    }, seconds);
  }
  async fillLibrary(): Promise<void> {
    for (const secret of ["trade", "read"]) {
      const [id, answer] = await this.addKey(secret);
      if (!answer.ok) throw new Error(answer.text as string);
      this.keys[secret] = id;
    }
  }
  /** An engine with its keys. */
  async open(): Promise<void> {
    await this.up();
    await this.fillLibrary();
  }
  /** Puts a version on, whatever ran before. */
  async put(files: Files): Promise<string> {
    const id = await this.submit(files);
    await this.done(this.approve(id));
    await this.until(() => this.trader?.version === id && this.trader.state === "running");
    return id;
  }
  /** Presses a button, with what it takes. */
  press(name: string, input: Json = {}): Promise<Json> {
    return this.ask("command", "trader", { name, value: input });
  }
  /** Has the trader run this, with `ctx` in reach; what comes of it is logged. */
  async run(code: string): Promise<void> {
    const more = { action: "run", message: { code }, from: "claude" };
    await this.done(this.send(this.request("tell", "trader", more), null));
  }
  /** The same with the trader running. */
  async trading(files: Files = trader()): Promise<void> {
    await this.open();
    await this.done(this.approve(await this.submit(files)));
    await this.until(() => this.trader?.state === "running");
  }
  get trader(): Json {
    return this.front.find("strategy", "trader")!;
  }
  async done(answer: Promise<Json>): Promise<void> {
    const { ok, text: why } = await answer;
    if (!ok) throw new Error(`refused: ${why}`);
  }
  async buy(): Promise<Json> {
    await this.done(this.press("buy", { size: 1 }));
    return this.order("waiting");
  }
  /** Waits for a line of the log or a message with these words. */
  logged(words: string): Promise<unknown> {
    return this.until(() => this.front.log.some((t) => t.includes(words)));
  }
  told(words: string): Promise<unknown> {
    return this.until(() => this.front.said.some((t) => t.includes(words)));
  }
}

/** Every fill has one signature of the owner behind it, and one more for each time the engine had
 * made sure that the one before came to nothing. Read from what the frontend was told of each
 * order's steps, at the end of every scene. */
function everyFillWasSigned(front: Frontend): void {
  const steps: Record<string, string[]> = {};
  for (const t of front.of("transition"))
    if (t.machine === "order") (steps[t.id] ??= []).push(t.event);
  for (const [id, events] of Object.entries(steps)) {
    const count = (...of: string[]): number => events.filter((e) => of.includes(e)).length;
    if (!count("FILL_FOUND")) continue;
    const signatures = 1 + count("NOT_FOUND", "REFUSED");
    const had = { order: id, fills: count("FILL_FOUND"), signatures: count("SIGNED") };
    expect(had).toEqual({ order: id, fills: 1, signatures });
  }
}

export const temporary = (): string => mkdtempSync("/tmp/engine-test-");

/** A scene on a stage of its own; they play side by side. */
export function play(name: string, scene: (s: Stage) => Promise<void>, config: Json = {}): void {
  const played = counted();
  test.concurrent(name, async () => {
    played();
    const dir = temporary();
    const s = await new Stage().set({ dir, ...config });
    try {
      await scene(s);
      everyFillWasSigned(s.front);
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
