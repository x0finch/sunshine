// What the parts of running strategies have in common: the engine's other parts, the processes that
// live now, and the few things each of them does with a run.
import type { Message } from "@sunshine/shared/records";
import { kindOf, trades } from "@sunshine/strategy/package";
import type { Box } from "../box/box.ts";
import type { Config } from "../config.ts";
import type { Keys } from "../keys/keys.ts";
import type { Notices } from "../owner/notify.ts";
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

  report(run: Run): void {
    const d = run.data;
    const m = d.manifest;
    const { name } = m;
    const { version, params, keys } = d;
    this.store.report("strategy", {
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
