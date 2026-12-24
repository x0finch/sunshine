// Submitted packages: which version is current, and whether another could take over.
import { join } from "node:path";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { label } from "@sunshine/shared/machine";
import {
  CODE,
  inRange,
  readPackage,
  type Manifest,
  type PageSpec,
  type StrategyManifest,
} from "@sunshine/shared/package";
import type { Keys as Chosen } from "@sunshine/shared/requests";
import type { Keys } from "./keys.ts";
import type { Package, Store } from "./store.ts";
import type { RunData, Thing } from "./things.ts";
import { logger } from "./util.ts";

const log = logger("engine.versions");
type Version = Thing<"package_version">;
type Params = RunData["params"];
export const NO_KEYS: Chosen = { trade: null, read: null };

function syntaxFault(files: Record<string, string>, code: string): string {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dirname, "syntax.ts")], {
    stdin: Buffer.from(files[code] ?? ""),
    env: {},
    timeout: 10_000,
  });
  if (!r.success) return `${code} 读不懂`;
  const line = r.stdout.toString().trim();
  return line ? `${code} 第 ${line} 行有语法错误` : "";
}

/** The metrics a strategy's page draws, and which of them is its funds, in which coin. */
function shownMetrics(files: Record<string, string>): Pick<RunData, "metrics" | "funds"> {
  const page = JSON.parse(files["ui.json"]!) as PageSpec;
  const shown = Object.values(page.elements);
  const funds = shown.find((e) => e.type === "Funds")?.props as RunData["funds"] | undefined;
  return {
    metrics: shown
      .filter((e) => e.type === "LineChart" || e.type === "Funds")
      .map((e) => String(e.props.metric)),
    funds: funds ? { metric: funds.metric, coin: funds.coin } : null,
  };
}

export class Versions {
  readonly #store: Store;
  readonly #keys: Keys;
  /** What to do once a strategy's version changed, one came in or went; set by the engine. */
  switched: (strategy: string) => void = () => {};
  submitted: (id: string, what: string, author: string, note: string) => void = () => {};
  withdrawn: (name: string, type: Manifest["type"]) => void = () => {};

  constructor(store: Store, keys: Keys) {
    this.#store = store;
    this.#keys = keys;
  }

  // Reading.

  files(id: string): Record<string, string> {
    const p = this.#store.package(id);
    if (p === null) throw new Error(`no version ${id}`);
    return p.files;
  }
  manifest(id: string): Manifest {
    const read = readPackage(this.files(id));
    if (!read.ok) throw new Error(`${id}: ${read.problems.join("; ")}`);
    return read.manifest;
  }
  #strategy(id: string): StrategyManifest {
    return this.manifest(id) as StrategyManifest;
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

  /** Why it could never run, or an empty text. */
  fault(t: Version): string {
    if (t.data.fault) return t.data.fault;
    // Taken before packages were written in TypeScript.
    return CODE[t.data.type] in this.files(t.id) ? "" : `它没有 ${CODE[t.data.type]}`;
  }

  // Taking a submission.

  async receive(p: Package): Promise<void> {
    const store = this.#store;
    if (hex(await hashOf(p.files)) !== p.hash)
      return log.error(`version ${p.id} does not match its hash; not taken`);
    const read = readPackage(p.files);
    // Its hash is right, so the frontend took it; then only another age of the platform's rules
    // refuses it here, and it is shown as what it says it is.
    const type = read.ok ? read.manifest.type : "venue.ts" in p.files ? "venue" : "strategy";
    const fault = read.ok ? syntaxFault(p.files, CODE[type]) : "";
    store.tx(() => {
      if (!store.addPackage(p)) return;
      for (const t of this.things(p.package))
        if (t.state === "submitted") {
          store.move(t, "NEWER_SUBMITTED");
          this.report(t);
        }
      const data = { package: p.package, type, result: null, fault };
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

  /** The own state the strategy would continue in; null when the version cannot say. */
  continues(t: Version): string | null {
    const run = this.#store.get("strategy_run", t.data.package);
    const m = this.#strategy(t.id);
    if (run === null) return m.states.initial;
    const { own } = run.data;
    if (Object.hasOwn(m.carries, own)) return m.carries[own]!;
    // A version written before this state cannot map it, but may have had it already.
    return t.state === "retired" && Object.hasOwn(m.states.labels, own) ? own : null;
  }

  /** Present values where still in range, defaults for the rest, and which those are. */
  parameters(t: Version): { values: Params; dropped: string[] } {
    const old = this.#store.get("strategy_run", t.data.package)?.data.params ?? {};
    const values: Params = {};
    const dropped: string[] = [];
    for (const [name, param] of Object.entries(this.#strategy(t.id).params)) {
      const had = Object.hasOwn(old, name);
      const keeps = had && inRange(param, old[name]);
      values[name] = keeps ? old[name]! : param.default;
      if (had && !keeps) dropped.push(param.label);
    }
    return { values, dropped };
  }

  report(t: Version): void {
    let blocked = this.fault(t);
    let dropped: string[] = [];
    const choice = t.state === "submitted" || t.state === "retired";
    if (!blocked && t.data.type === "strategy" && choice) {
      if (this.continues(t) === null) {
        const { own_label } = this.#store.the("strategy_run", t.data.package).data;
        blocked = `它没有说明怎么接着“${own_label}”继续，现在不能切换`;
      } else blocked = this.#noVenue(t);
      dropped = this.parameters(t).dropped;
    }
    const { result } = t.data;
    this.#store.report("version", { id: t.id, state: t.state, blocked, dropped, result });
  }

  /** What stands in the way may be another thing for the engine that starts now. */
  restarted(): void {
    for (const t of this.#store.all("package_version", "submitted", "retired")) this.report(t);
  }

  #noVenue(t: Version): string {
    const { venue } = this.#strategy(t.id);
    const runs = this.things(venue).some((v) => v.state === "current" && !this.fault(v));
    return runs ? "" : `先批准交易所包 ${venue}`;
  }
  /** Whether a strategy can be approved hangs on its venue. */
  #venuesChanged(): void {
    for (const t of this.#store.all("package_version", "submitted", "retired"))
      if (t.data.type === "strategy") this.report(t);
  }
  reportAll(name: string): void {
    for (const t of this.things(name))
      if (["submitted", "retired", "current"].includes(t.state)) this.report(t);
  }

  /** Approves or rolls back, on these keys or those it has. Returns why not, or nothing. */
  decide(
    id: string,
    event: "APPROVED" | "ROLL_BACK",
    hash: string,
    given: Chosen | null = null,
  ): string {
    const store = this.#store;
    const t = store.get("package_version", id);
    const p = store.package(id);
    if (t === null || p === null) return "引擎没有这个版本";
    if (p.hash !== hash) return "你看到的内容和引擎收到的不一样，没有批准";
    // Done before a restart cut the answer off, or asked twice.
    if (t.state === "current") return "";
    const fault = this.fault(t);
    if (fault) return `${fault}，不能切换`;
    const { package: name, type } = t.data;
    const venue = type === "venue";
    const own = venue ? null : this.continues(t);
    let chosen = given;
    if (!venue) {
      const without = this.#noVenue(t);
      if (without) return without;
      chosen ??= store.get("strategy_run", name)?.data.keys ?? NO_KEYS;
      const why = this.#keys.problem(this.#strategy(id), chosen);
      if (why) return why;
    }
    const before = t.state;
    let runs = false;
    const why = store.tx(() => {
      const effects = store.move(t, event, { state_maps: venue || own !== null });
      if (effects === null)
        return `这个版本现在是“${label("package_version", before)}”，不能这样做`;
      if (effects.includes("tell_owner_missing_state")) {
        this.report(t);
        return "它没有说明怎么接着现在的状态继续，不能切换";
      }
      if (effects.includes("retire_current")) this.#retire(t);
      if (effects.includes("switch_run") && own !== null) {
        this.#takeOver(t, own, chosen ?? NO_KEYS);
        runs = true;
      }
      this.reportAll(name);
      this.report(t);
      if (venue) this.#venuesChanged();
      return "";
    });
    if (runs) this.switched(name);
    return why;
  }

  #retire(by: Version): void {
    for (const t of this.things(by.data.package))
      if (t.id !== by.id && t.state === "current") {
        this.#store.move(t, "OTHER_CURRENT");
        this.report(t);
        this.withdrawn(t.data.package, t.data.type);
      }
  }

  #takeOver(t: Version, own: string, chosen: Chosen): void {
    const store = this.#store;
    const id = t.data.package;
    const manifest = this.#strategy(t.id);
    const changes = {
      version: t.id,
      manifest,
      own,
      own_label: manifest.states.labels[own]!,
      params: this.parameters(t).values,
      keys: { trade: chosen.trade, read: chosen.read },
      ...shownMetrics(this.files(t.id)),
      failures: 0,
    };
    const run = store.get("strategy_run", id);
    if (run === null) {
      const blank = { memory: {}, report: {}, has: null, began: null, todo: [] };
      store.create("strategy_run", id, { ...changes, ...blank });
      store.create("opens_switch", id, {});
      store.create("strategy_health", id, {});
      return;
    }
    if (run.data.own !== own) store.record("strategy_own", id, "CARRIED", run.data.own, own);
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
