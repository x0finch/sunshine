// Submitted strategies: which version is current, and whether another could take over.
import { join } from "node:path";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { label } from "@sunshine/shared/machine";
import {
  CODE,
  declared,
  fundsOf,
  inRange,
  type Manifest,
  PAGE,
  paramsOf,
  personal,
  readPackage,
  varies,
  writtenIn,
  type Written,
} from "@sunshine/shared/package";
import type { Keys as Chosen } from "@sunshine/shared/requests";
import { Box } from "./box.ts";
import type { Config } from "./config.ts";
import type { Keys } from "./keys.ts";
import { OPEN } from "./orders.ts";
import type { Package, Store } from "./store.ts";
import type { RunData, Thing } from "./things.ts";
import { Failed, Gone, logger, messageOf } from "./util.ts";

const log = logger("engine.versions");
type Version = Thing<"package_version">;
type Params = RunData["params"];
export const NO_KEYS: Chosen = { trade: null, read: null };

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
  /** What to do once a strategy's version changed, one came in or went; set by the engine. */
  switched: (strategy: string) => void = () => {};
  /** The same when only its page is another. */
  redrawn: (strategy: string) => void = () => {};
  /** What a version said when it could not be put on, for the log. */
  failed: (strategy: string, text: string) => void = () => {};
  submitted: (id: string, what: string, author: string, note: string) => void = () => {};
  withdrawn: (name: string) => void = () => {};

  constructor(store: Store, config: Config, keys: Keys) {
    this.#store = store;
    this.#config = config;
    this.#keys = keys;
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
    return declared(this.#written(id).manifest);
  }

  things(name: string): Version[] {
    return this.#store
      .versionsOf(name)
      .map((v) => this.#store.get("package_version", v))
      .filter((t) => t !== null);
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
        this.#store.history("package_version", t.id).some(([, to]) => to === "current") &&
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

  async receive(p: Package): Promise<void> {
    const store = this.#store;
    if (hex(await hashOf(p.files)) !== p.hash)
      return log.error(`version ${p.id} does not match its hash; not taken`);
    const read = readPackage(p.files);
    const fault = read.ok ? syntaxFault(p.files) : "";
    store.tx(() => {
      if (!store.addPackage(p)) return;
      for (const t of this.things(p.package))
        if (t.state === "submitted") {
          store.move(t, "NEWER_SUBMITTED");
          this.report(t);
        }
      const data = { package: p.package, result: null, fault };
      const t = store.create("package_version", p.id, data);
      if (read.ok) this.submitted(p.id, `${read.manifest.name} 第 ${p.n} 版`, p.author, p.note);
      else {
        store.move(t, "REJECTED");
        log.error(`version ${p.id}: ${read.problems.join("; ")}`);
      }
      this.report(t);
    });
  }

  // What the owner decides on.

  /** Present values where still in range, defaults for the rest, and which those are. */
  parameters(t: Version): { values: Params; dropped: string[] } {
    const old = this.#store.get("strategy_run", t.data.package)?.data.params ?? {};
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
    const blocked = this.fault(t);
    let dropped: string[] = [];
    const choice = t.state === "submitted" || t.state === "retired";
    if (!blocked && choice) {
      dropped = this.parameters(t).dropped;
    }
    const { result } = t.data;
    const display = !blocked && choice && this.#display(t);
    this.#store.report("version", { id: t.id, state: t.state, blocked, display, dropped, result });
  }

  /** What stands in the way may be another thing for the engine that starts now. */
  restarted(): void {
    for (const t of this.#store.all("package_version", "submitted", "retired")) this.report(t);
  }

  reportAll(name: string): void {
    for (const t of this.things(name))
      if (["submitted", "retired", "current"].includes(t.state)) this.report(t);
  }

  /** Loads a version that the owner approved and has it say what it starts from. Nothing of what
   * runs is touched: when this fails, that goes on. */
  async #start(t: Version): Promise<Start> {
    const name = t.data.package;
    const box = await Box.start(this.files(t.id), this.#config);
    try {
      // Read only once its code is loaded, which takes longer than some strategies rest.
      const run = this.#store.get("strategy_run", name);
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
    const t = store.get("package_version", id);
    const p = store.package(id);
    if (t === null || p === null) return "引擎没有这个版本";
    if (p.hash !== hash) return "你看到的内容和引擎收到的不一样，没有批准";
    // Done before a restart cut the answer off, or asked twice.
    if (t.state === "current") return "";
    const fault = this.fault(t);
    if (fault) return `${fault}，不能切换`;
    const name = t.data.package;
    const had = store.get("strategy_run", name)?.data;
    // What becomes of that order is told nobody, and the new one would not know what it is.
    if (had && !this.readable(had.version) && this.#orderOf(name))
      return "旧版本还有订单没有结束，等它结束再换";
    const chosen = given ?? had?.keys ?? NO_KEYS;
    const problem = this.#keys.problem(this.manifest(id), chosen);
    if (problem) return problem;
    const keys = (d?: RunData): string => JSON.stringify([d?.keys.trade, d?.keys.read]);
    // On other keys it is another strategy to the venue, and starts anew.
    const display = this.#display(t) && keys(had) === JSON.stringify([chosen.trade, chosen.read]);
    // Asked before any code of it runs: only a version that may still become current is tried out.
    const may = store.step("package_version", t.state, event);
    let start: Start | null = null;
    if (may?.effects.includes("switch_run") && !display)
      try {
        start = await this.#start(t);
      } catch (e) {
        if (!(e instanceof Failed || e instanceof Gone)) throw e;
        this.failed(name, `${id}: ${messageOf(e)}`);
        const said = messageOf(e).split("\n")[0]!.slice(0, 200);
        return `新版本的代码跑不起来，没有换上：${said}`;
      }
    const before = t.state;
    let runs = false;
    const why = store.tx(() => {
      const now = store.get("strategy_run", name)?.data;
      const same = (a?: RunData, b?: RunData): boolean =>
        a?.version === b?.version &&
        JSON.stringify([a?.memory, a?.params]) === JSON.stringify([b?.memory, b?.params]);
      if (had?.version !== now?.version || keys(had) !== keys(now)) return null;
      if (!same(start ? start.had : had, now)) return null;
      const effects = store.move(t, event);
      if (effects === null)
        return `这个版本现在是“${label("package_version", before)}”，不能这样做`;
      if (effects.includes("retire_current")) this.#retire(t, display);
      if (effects.includes("switch_run")) {
        if (display) this.#redraw(t);
        else if (start !== null) this.#takeOver(t, start, chosen);
        runs = true;
      }
      this.reportAll(name);
      this.report(t);
      return "";
    });
    if (runs) (display ? this.redrawn : this.switched)(name);
    return why;
  }

  /** The same strategy with another page: its state, orders and process stay as they are. */
  #redraw(t: Version): void {
    const run = this.#store.the("strategy_run", t.data.package);
    Object.assign(run.data, { version: t.id, began: run.data.has });
    this.#store.save(run);
  }

  #retire(by: Version, display: boolean): void {
    for (const t of this.things(by.data.package))
      if (t.id !== by.id && t.state === "current") {
        this.#store.move(t, "OTHER_CURRENT");
        this.report(t);
        if (!display) this.withdrawn(t.data.package);
      }
  }

  #takeOver(t: Version, { memory }: Start, chosen: Chosen): void {
    const store = this.#store;
    const id = t.data.package;
    const manifest: Written = this.#written(t.id).manifest;
    const changes = {
      ...{ version: t.id, manifest },
      params: this.parameters(t).values,
      keys: { trade: chosen.trade, read: chosen.read },
      ...{ funds: fundsOf(declared(manifest)), memory, failures: 0 },
    };
    const run = store.get("strategy_run", id);
    if (run === null) {
      const blank = { has: null, began: null, todo: [] };
      store.create("strategy_run", id, { ...changes, ...blank });
      store.create("opens_switch", id, {});
      store.create("strategy_health", id, {});
      return;
    }
    delete run.data.timers;
    const health = store.get("strategy_health", id);
    if (health) store.move(health, "NEW_VERSION");
    // What it has goes on, unless it is counted in another coin now.
    const [now, was] = [changes.funds, run.data.funds];
    const same = now?.metric === was?.metric && now?.coin === was?.coin;
    const has = same ? run.data.has : null;
    Object.assign(run.data, changes, { has, began: has });
    store.save(run);
  }

  /** Rejects or bans a version. Returns why not, or an empty text. */
  drop(id: string, event: "REJECTED" | "BANNED"): string {
    const t = this.#store.get("package_version", id);
    if (t === null) return "引擎没有这个版本";
    const before = t.state;
    return this.#store.tx(() => {
      if (this.#store.move(t, event) === null)
        return `这个版本现在是“${label("package_version", before)}”，不能这样做`;
      this.report(t);
      return "";
    });
  }
}
