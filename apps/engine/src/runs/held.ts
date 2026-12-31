// What the parts of running strategies have in common: the engine's other parts, the processes that
// live now, and the few things each of them does with a run.
import type { Message, StrategyRecord } from "@sunshine/shared/records";
import { kindOf, trades } from "@sunshine/strategy/package";
import type { Box } from "../box/box.ts";
import type { Config } from "../config.ts";
import type { Keys } from "../keys/keys.ts";
import type { Notices } from "../notify.ts";
import type { Orders } from "../orders/orders.ts";
import type { Store } from "../store/store.ts";
import type { Thing } from "../store/things.ts";
import { Bell, iso, Tasks } from "../util.ts";
import type { Versions } from "../versions/versions.ts";

export type Run = Thing<"strategyRun">;
export interface Live {
  task: Promise<void>;
  /** Ends the work this strategy is at, for something else. */
  end: AbortController;
  box: Box | null;
  /** Rings when there is something for the strategy to do before its next tick. */
  wake: Bell;
}

/** What stands on the overview is one word or figure; anything else is not for it. */
const shownOf = (v: unknown): string | number | boolean | null =>
  typeof v === "string"
    ? v.slice(0, 60)
    : typeof v === "number" || typeof v === "boolean"
      ? v
      : null;

/** How often a strategy that somebody looks at says how it stands, with nothing new to say. */
const LOOKED_AT_MS = 45_000;
/** When what is said of a strategy may wait. */
export type Told = "now" | "moved" | "asked" | "glanced";
interface Waiting {
  figures: Map<string, { at: string; value: number }>;
  version: string | null;
}

export class Held {
  readonly store: Store;
  readonly config: Config;
  readonly versions: Versions;
  readonly orders: Orders;
  readonly notices: Notices;
  readonly keys: Keys;
  readonly tasks = new Tasks("engine.runs");
  readonly live = new Map<string, Live>();
  /** Rings when a command came to something. */
  readonly came = new Bell();
  /** What was last said of each strategy, and when. */
  readonly #said = new Map<string, { words: string; figures: string; at: number }>();
  /** What goes with the next thing said of each. */
  readonly #waiting = new Map<string, Waiting>();

  constructor(
    ...[store, config, versions, orders, notices, keys]: [
      Store,
      Config,
      Versions,
      Orders,
      Notices,
      Keys,
    ]
  ) {
    this.store = store;
    this.config = config;
    this.versions = versions;
    this.orders = orders;
    this.notices = notices;
    this.keys = keys;
  }

  get(id: string): Run | null {
    return this.store.get("strategyRun", id);
  }
  the(id: string): Run {
    return this.store.the("strategyRun", id);
  }
  move(id: string, event: string, facts: Record<string, boolean> = {}): string[] {
    return this.store.move(this.the(id), event, facts) ?? [];
  }
  /** One of the machines a strategy has beside its run; made here for a run of before it had it. */
  beside<K extends "strategyFalls" | "faultNotice">(machine: K, id: string): Thing<K> {
    return this.store.get(machine, id) ?? this.store.create(machine, id, {});
  }

  /** A figure whose course is kept. It goes with what is next said of the strategy. */
  figure(id: string, name: string, at: string, value: number): void {
    this.#waits(id).figures.set(name, { at, value });
  }
  /** What its version came to is another figure now. */
  result(id: string, version: string): void {
    this.#waits(id).version = version;
  }
  #waits(id: string): Waiting {
    const waiting = this.#waiting.get(id) ?? { figures: new Map(), version: null };
    this.#waiting.set(id, waiting);
    return waiting;
  }

  /** Says how a strategy stands. `now`: whatever it says. `moved`, after a call that only the clock
   * asked for: at once what it says in words, and figures that are others only once the last ones
   * were said long enough ago, for D1 counts every row and a strategy is called every minute.
   * `asked`, as somebody looks at it: when anything is another, and else once a minute or so, by which
   * the page sees that it is still called. `glanced`, as somebody reads a list it is on: when anything
   * is another. */
  report(run: Run, told: Told = "now"): void {
    const d = run.data;
    const m = d.manifest;
    const { name } = m;
    const { version, params, keys } = d;
    const record: StrategyRecord = {
      id: run.id,
      state: run.state,
      opens: this.store.get("opensSwitch", run.id)?.state ?? "open",
      health: this.store.get("strategyHealth", run.id)?.state ?? "well",
      updatedAt: d.workedAt ?? "",
      ...{ name, kind: kindOf(m), trades: trades(m) },
      ...{ version, params, report: d.memory, keys },
      overview: Object.entries(m.state).flatMap(([field, { overview, label, unit }]) =>
        overview ? [{ label, unit, value: shownOf(d.memory[field] ?? d.params[field]) }] : [],
      ),
      funds: d.funds && { ...d.funds, now: d.has },
      // What keeps it from trading although it runs.
      trouble: this.keys.problem(m, d.keys),
    };
    const { report, updatedAt: _, funds, overview, ...rest } = record;
    const inWords = overview.map((o) => (typeof o.value === "number" ? null : o.value));
    const words = JSON.stringify([rest, inWords]);
    const figures = JSON.stringify([report, funds, overview]);
    const last = this.#said.get(run.id);
    const at = this.store.now().getTime();
    const waited = last !== undefined && at - last.at >= this.config.pace.figures * 1000;
    const others = last?.figures !== figures;
    const looked = told === "asked" && (others || at - (last?.at ?? 0) >= LOOKED_AT_MS);
    const read = told === "glanced" && others;
    const due = told === "now" || last?.words !== words || looked || read || (others && waited);
    if (!due) return;
    const waiting = this.#waits(run.id);
    this.#waiting.delete(run.id);
    this.#said.set(run.id, { words, figures, at });
    this.store.tx(() => {
      this.store.report("strategy", record);
      for (const [figure, point] of waiting.figures)
        this.store.report("metric", { strategy: run.id, name: figure, ...point });
      if (waiting.version !== null)
        this.versions.report(this.store.the("packageVersion", waiting.version));
    });
  }

  trouble(id: string, said: Pick<Message, "what" | "of" | "lines">, about?: string): void {
    const open = { label: "看日志", path: `/strategies/${id}?tab=logs` };
    this.notices.say("strategy", { ...said, tone: "bad", quote: null, open }, about);
  }

  write(id: string, level: "info" | "warning" | "error", text: string): void {
    const version = this.get(id)?.data.version ?? "";
    const at = iso(this.store.now());
    this.store.report("log", { strategy: id, version, at, level, text: text.slice(0, 4000) });
  }
}
