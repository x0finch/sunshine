// Submitted strategies: which version is current, and whether another could take over.
import { join } from "node:path";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { label } from "@sunshine/shared/machine";
import {
  CODE,
  fundsOf,
  inRange,
  type Manifest,
  PAGE,
  paramsOf,
  personal,
  readPackage,
  varies,
  writtenIn,
} from "@sunshine/strategy/package";
import type { Keys as Chosen } from "@sunshine/shared/requests";
import { RELEASED } from "@sunshine/shared/versions";
import { z } from "zod";
import type { StartBox } from "../box/box.ts";
import type { Config } from "../config.ts";
import type { Keys } from "../keys/keys.ts";
import { OPEN } from "../orders/orders.ts";
import type { Package, Store } from "../store/store.ts";
import type { RunData, Thing } from "../store/things.ts";
import { Failed, Gone, iso, logger, messageOf, Refused } from "../util.ts";

const log = logger("engine.versions");
type Version = Thing<"packageVersion">;
type Params = RunData["params"];
export const NO_KEYS: Chosen = {};

function syntaxFault(files: Record<string, string>): string {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dirname, "syntax.ts")], {
    stdin: Buffer.from(files[CODE] ?? ""),
    env: {},
    timeout: 10_000,
  });
  if (!r.success) return `${CODE} 读不懂`;
  const line = r.stdout.toString().trim();
  return line ? `${CODE} 第 ${line} 行有语法错误` : "";
}

/** How often a new version's state is worked out again because the strategy went on meanwhile. */
/** What is kept of a strategy beside its run, each a machine of its own. */
const ALONGSIDE = ["opensSwitch", "strategyHealth", "strategyFalls", "faultNotice"] as const;
/** A version as the frontend hands it over. */
const Received = z.object({
  ...{ seq: z.number().int().positive(), id: z.string().min(1), package: z.string().min(1) },
  ...{ n: z.number().int(), hash: z.string(), author: z.string(), base: z.string() },
  ...{ note: z.string(), createdAt: z.string(), files: z.record(z.string(), z.string()) },
});
const TRIES = 5;
const MOST_BYTES = 200_000;
type State = RunData["memory"];
/** What a version starts from. */
interface Start {
  memory: State;
  /** What the strategy was when this was worked out of it. */
  had: RunData | undefined;
}

export class Versions {
  readonly #store: Store;
  readonly #config: Config;
  readonly #keys: Keys;
  readonly #startBox: StartBox;

  constructor(store: Store, config: Config, keys: Keys, start: StartBox) {
    this.#store = store;
    this.#config = config;
    this.#keys = keys;
    this.#startBox = start;
  }

  // Reading.

  files(id: string): Record<string, string> {
    const p = this.#store.package(id);
    if (p === null) throw new Error(`no version ${id}`);
    return p.files;
  }
  #written(id: string): ReturnType<typeof writtenIn> {
    // The rest was read when it came in: a rule made since must not stop what the owner approved.
    try {
      return writtenIn(JSON.parse(this.files(id)["manifest.json"] ?? "null"));
    } catch {
      return writtenIn(null);
    }
  }
  /** Not one written for an engine that ran them otherwise. */
  readable(id: string): boolean {
    return this.#written(id).readable;
  }
  manifest(id: string): Manifest {
    return this.#written(id).manifest;
  }

  things(name: string): Version[] {
    return this.#store
      .versionsOf(name)
      .map((v) => this.#store.get("packageVersion", v))
      .filter((t) => t !== null);
  }
  /** Which draft of its package it is. */
  #draft(id: string): number {
    return this.#store.package(id)?.n ?? 0;
  }
  /** Which version it is among those the owner approved, in the order they were handed in; null
   * for a draft. Approving one forgets those before it, so the order is also that of approval. */
  release(t: Version): number | null {
    if (!RELEASED.includes(t.state)) return null;
    const n = this.#draft(t.id);
    const before = this.things(t.data.package).filter(
      (o) => RELEASED.includes(o.state) && this.#draft(o.id) <= n,
    );
    return before.length;
  }
  /** For a draft: which version it would be, and which draft of that it is, counted among those of
   * its package that are no version, the rejected too, in the order they were handed in. Approving
   * one forgets those before it, so the count begins anew with every version. Null for a version. */
  round(t: Version): { of: number; nth: number } | null {
    if (RELEASED.includes(t.state) || t.state === "dropped") return null;
    const n = this.#draft(t.id);
    const all = this.things(t.data.package);
    const versions = all.filter((o) => RELEASED.includes(o.state));
    const waits = (o: Version): boolean => !RELEASED.includes(o.state) && o.state !== "dropped";
    const drafts = all.filter((o) => waits(o) && this.#draft(o.id) <= n);
    return { of: versions.length + 1, nth: drafts.length };
  }
  current(name: string): string | null {
    return this.things(name).find((t) => t.state === "current")?.id ?? null;
  }

  /** Why it could never run, or an empty text. It raises nothing: what an agent sent must not stand in
   * the way of what the owner asks for. */
  fault(t: Version): string {
    if (t.data.fault) return t.data.fault;
    // Taken before strategies were written in TypeScript, or a package for an exchange.
    if (!(CODE in this.files(t.id))) return `它没有 ${CODE}`;
    if (!this.readable(t.id)) return "引擎不支持它的 manifest.json 写法";
    if (varies(this.manifest(t.id)) && this.#sawAccount(t.data.package))
      return "它以前的版本能看账户或下单，所以它读外部网站时不能自己填参数";
    return "";
  }

  /** Whether any version that ever ran could have stored what the owner has. */
  #sawAccount(name: string): boolean {
    return this.things(name).some(
      (t) =>
        this.#store.history("packageVersion", t.id).some(([, to]) => to === "current") &&
        personal(this.manifest(t.id)),
    );
  }

  /** Whether nothing but the page differs from what runs, so that nothing has to stop for it. */
  #display(t: Version): boolean {
    const now = this.current(t.data.package);
    if (now === null || now === t.id) return false;
    const [a, b] = [this.files(now), this.files(t.id)];
    return PAGE in a && PAGE in b && [CODE, "manifest.json"].every((f) => a[f] === b[f]);
  }

  // Taking a submission.

  /** Takes a version the frontend hands over. One it cannot read as a version is passed over for
   * good, so that those after it come; it raises only when it cannot even tell which one it was. */
  async receive(given: unknown): Promise<void> {
    const store = this.#store;
    const taken = Received.safeParse(given);
    if (!taken.success) {
      const { seq } = Object(given) as { seq?: unknown };
      if (!Number.isSafeInteger(seq)) throw new Refused("a version came without its number");
      store.passPackage(seq as number, given);
      return log.error(`version number ${String(seq)} is no version; passed over`);
    }
    const p: Package = taken.data;
    if (hex(await hashOf(p.files)) !== p.hash)
      return log.error(`version ${p.id} does not match its hash; not taken`);
    const read = readPackage(p.files);
    const fault = read.ok ? syntaxFault(p.files) : "";
    store.tx(() => {
      if (!store.addPackage(p)) return;
      // Those that wait stay as they are: the owner approves the one looked at.
      const data = { package: p.package, result: null, fault };
      const t = store.create("packageVersion", p.id, data);
      if (read.ok) return;
      store.move(t, "REJECTED");
      log.error(`version ${p.id}: ${read.problems.join("; ")}`);
    });
  }

  // What the owner decides on.

  /** Present values where still in range, defaults for the rest, and which those are. */
  parameters(t: Version): { values: Params; dropped: string[] } {
    const old = this.#store.get("strategyRun", t.data.package)?.data.params ?? {};
    const values: Params = {};
    const dropped: string[] = [];
    for (const [name, param] of Object.entries(paramsOf(this.manifest(t.id)))) {
      const had = Object.hasOwn(old, name);
      const keeps = had && inRange(param, old[name]);
      values[name] = keeps ? old[name]! : param.default;
      if (had && !keeps) dropped.push(param.label);
    }
    return { values, dropped };
  }

  report(t: Version): void {
    const store = this.#store;
    // Of one that is forgotten only that much is said, so that the pages forget it too.
    if (t.state === "dropped") {
      const none = { release: null, draft: null };
      const gone = { blocked: "", display: false, dropped: [], result: null, ...none };
      return store.report("version", { id: t.id, state: t.state, ...gone });
    }
    const blocked = this.fault(t);
    let dropped: string[] = [];
    const choice = t.state === "submitted" || t.state === "retired";
    if (!blocked && choice) {
      dropped = this.parameters(t).dropped;
    }
    const { result } = t.data;
    const display = !blocked && choice && this.#display(t);
    const release = this.release(t);
    const draft = this.round(t);
    store.report("version", {
      id: t.id,
      state: t.state,
      release,
      draft,
      blocked,
      display,
      dropped,
      result,
    });
  }

  /** What stands in the way may be another thing for the engine that starts now. */
  restarted(): void {
    for (const t of this.#store.all("packageVersion")) this.report(t);
  }

  /** What stands in the way of the others, and which version each is, follow from which is current. */
  reportAll(name: string): void {
    for (const t of this.things(name)) this.report(t);
  }

  /** Loads a version that the owner approved and has it say what it starts from. Nothing of what
   * runs is touched: when this fails, that goes on. */
  async #start(t: Version): Promise<Start> {
    const name = t.data.package;
    const box = await this.#startBox(this.files(t.id));
    try {
      // Read only once its code is loaded, which takes longer than some strategies rest.
      const run = this.#store.get("strategyRun", name);
      // Of one it cannot read nothing is kept.
      const none = run === null || !this.readable(run.data.version);
      const old = none ? null : { ...run.data.memory, ...run.data.params };
      const said = await box.call("begin", [old], { seconds: this.#config.pace.call });
      const memory = said.memory as State;
      for (const name of Object.keys(paramsOf(this.manifest(t.id)))) delete memory[name];
      if (Buffer.byteLength(JSON.stringify(memory)) > MOST_BYTES)
        throw new Failed(`the state is an object of at most ${MOST_BYTES} bytes`);
      return { memory, had: run?.data };
    } finally {
      await box.stop();
    }
  }

  #orderOf(name: string): boolean {
    return this.#store.all("order", ...OPEN).some((o) => o.data.strategy === name);
  }

  /** Approves or rolls back, on these keys or those it has. Returns why not, or nothing. */
  async decide(
    id: string,
    event: "APPROVED" | "ROLL_BACK",
    hash: string,
    given: Chosen | null = null,
  ): Promise<string> {
    for (let n = 0; n < TRIES; n++) {
      const why = await this.#decide(id, event, hash, given);
      if (why !== null) return why;
    }
    return "策略正忙，没有换上，请再试一次";
  }

  /** Null when the strategy went on while the version was tried out. */
  async #decide(
    id: string,
    event: "APPROVED" | "ROLL_BACK",
    hash: string,
    given: Chosen | null,
  ): Promise<string | null> {
    const store = this.#store;
    const t = store.get("packageVersion", id);
    const p = store.package(id);
    if (t === null || p === null) return "引擎没有这个版本";
    if (p.hash !== hash) return "你看到的内容和引擎收到的不一样，没有批准";
    // Done before a restart cut the answer off, or asked twice.
    if (t.state === "current") return "";
    const fault = this.fault(t);
    if (fault) return `${fault}，不能切换`;
    const name = t.data.package;
    const had = store.get("strategyRun", name)?.data;
    // Nobody can follow that order any more, and while it is open the new one could propose none.
    if (had && !this.readable(had.version) && this.#orderOf(name))
      return "旧版本还有一张订单没有结果，引擎查不了它。请用另一个 id 提交新策略";
    const chosen = given ?? had?.keys ?? NO_KEYS;
    const problem = this.#keys.problem(this.manifest(id), chosen);
    if (problem) return problem;
    const listed = (of: Chosen = {}): string =>
      Object.entries(of)
        .map(([secret, id]) => `${secret} ${id}`)
        .sort()
        .join();
    const keys = (d?: RunData): string => listed(d?.keys);
    // On other keys it is another strategy to the exchange, and starts anew.
    const display = this.#display(t) && keys(had) === listed(chosen);
    // Asked before any code of it runs: only a version that may still become current is tried out.
    const guards = { pageOnly: display };
    const may = store.step("packageVersion", t.state, event, guards);
    let start: Start | null = null;
    if (may?.effects.includes("switchRun"))
      try {
        start = await this.#start(t);
      } catch (e) {
        if (!(e instanceof Failed || e instanceof Gone)) throw e;
        const at = iso(store.now());
        const text = `${id}: ${messageOf(e)}`.slice(0, 4000);
        const version = had?.version ?? "";
        store.report("log", { strategy: name, version, at, level: "error", text });
        const said = messageOf(e).split("\n")[0]!.slice(0, 200);
        return `新版本的代码跑不起来，没有换上：${said}`;
      }
    const before = t.state;
    return store.tx(() => {
      const now = store.get("strategyRun", name)?.data;
      const same = (a?: RunData, b?: RunData): boolean =>
        a?.version === b?.version &&
        JSON.stringify([a?.memory, a?.params]) === JSON.stringify([b?.memory, b?.params]);
      if (had?.version !== now?.version || keys(had) !== keys(now)) return null;
      if (!same(start ? start.had : had, now)) return null;
      const effects = store.move(t, event, guards);
      if (effects === null) return `这个版本现在是“${label("packageVersion", before)}”，不能这样做`;
      if (effects.includes("retireCurrent")) this.#retire(t);
      if (effects.includes("switchPage")) this.#redraw(t);
      if (effects.includes("switchRun") && start !== null) this.#takeOver(t, start, chosen);
      if (effects.includes("dropEarlier")) this.#dropEarlier(t);
      this.reportAll(name);
      return "";
    });
  }

  /** The same strategy with another page: its state, orders and process stay as they are. */
  #redraw(t: Version): void {
    const run = this.#store.the("strategyRun", t.data.package);
    Object.assign(run.data, { version: t.id, began: run.data.has });
    this.#store.save(run);
  }

  /** The drafts handed in before the one approved: whether they waited or were rejected, the owner
   * chose this one over them, and their author has them where they were written. */
  #dropEarlier(than: Version): void {
    const n = this.#draft(than.id);
    for (const t of this.things(than.data.package)) {
      if (this.#draft(t.id) >= n) continue;
      const effects = this.#store.move(t, "LATER_APPROVED");
      if (effects?.includes("forget")) this.#store.forgetPackage(t.id);
    }
  }

  #retire(by: Version): void {
    for (const t of this.things(by.data.package))
      if (t.id !== by.id && t.state === "current") this.#store.move(t, "OTHER_CURRENT");
  }

  #takeOver(t: Version, { memory }: Start, chosen: Chosen): void {
    const store = this.#store;
    const id = t.data.package;
    const manifest: Manifest = this.#written(t.id).manifest;
    const changes = {
      ...{ version: t.id, manifest },
      params: this.parameters(t).values,
      keys: chosen,
      ...{ funds: fundsOf(manifest), memory, failures: 0 },
    };
    const run = store.get("strategyRun", id);
    if (run === null) {
      const blank = { has: null, began: null, todo: [] };
      store.create("strategyRun", id, { ...changes, ...blank });
      for (const machine of ALONGSIDE) store.create(machine, id, {});
      return;
    }
    delete run.data.timetable;
    delete run.data.timers;
    const health = store.get("strategyHealth", id);
    if (health) store.move(health, "NEW_VERSION");
    const falls = store.get("strategyFalls", id);
    if (falls) store.move(falls, "STEADY");
    // What it has goes on, unless it is counted in another coin now.
    const [now, was] = [changes.funds, run.data.funds];
    const same = now?.metric === was?.metric && now?.coin === was?.coin;
    const has = same ? run.data.has : null;
    Object.assign(run.data, changes, { has, began: has });
    store.save(run);
  }

  /** Rejects or bans a version. Returns why not, or an empty text. */
  drop(id: string, event: "REJECTED" | "BANNED"): string {
    const t = this.#store.get("packageVersion", id);
    if (t === null) return "引擎没有这个版本";
    const before = t.state;
    return this.#store.tx(() => {
      if (this.#store.move(t, event) === null)
        return `这个版本现在是“${label("packageVersion", before)}”，不能这样做`;
      return "";
    });
  }
}
