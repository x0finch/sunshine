// Strategies running, each in a process of its own that can fall without the others. This is what
// the rest of the engine knows of them; how it is done stands beside it, a file to a subject: the
// life of a process (life.ts), one call into a strategy (call.ts), what it is to do (todos.ts), and
// what the owner is told when it does not work (health.ts).
import { buttonsOf, heard, inRange, paramsOf } from "@sunshine/strategy/package";
import type { Message } from "@sunshine/shared/records";
import type { Keys as Chosen, OwnerRequest } from "@sunshine/shared/requests";
import type { Box, StartBox } from "../box/box.ts";
import type { Capabilities } from "../capabilities/capabilities.ts";
import type { Config } from "../config.ts";
import type { Keys } from "../keys/keys.ts";
import type { Notices } from "../notify.ts";
import type { Orders } from "../orders/orders.ts";
import type { Store } from "../store/store.ts";
import type { EndedOrder } from "../store/things.ts";
import type { Versions } from "../versions/versions.ts";
import { Calls } from "./call.ts";
import { Health } from "./health.ts";
import { Held, type Run } from "./held.ts";
import { Life } from "./life.ts";
import { Todos } from "./todos.ts";

export { MOST_READS } from "./call.ts";

/** The platform's command that has a strategy do now what it does by the clock. */
const CALL_NOW = "callNow";

export class Runs {
  readonly #held: Held;
  readonly #todos: Todos;
  readonly #health: Health;
  readonly #calls: Calls;
  readonly #life: Life;

  constructor(
    store: Store,
    config: Config,
    versions: Versions,
    orders: Orders,
    notices: Notices,
    keys: Keys,
    capabilities: Capabilities,
    start: StartBox,
  ) {
    this.#held = new Held(store, config, versions, orders, notices, keys);
    this.#todos = new Todos(this.#held);
    this.#health = new Health(this.#held);
    // Through `this.store`, so that whoever stands in for it there is the one that is called.
    const stored: Calls["store"] = (...given) => this.store(...given);
    this.#calls = new Calls(this.#held, this.#todos, this.#health, capabilities, stored);
    this.#life = new Life(this.#held, this.#todos, this.#health, this.#calls, start);
  }

  report(run: Run): void {
    this.#held.report(run);
  }
  /** Somebody looks at it, or reads a list it is on: says how it stands. */
  show(id: string, how: "asked" | "glanced"): void {
    const run = this.#held.get(id);
    if (run !== null) this.#held.report(run, how);
  }
  trouble(id: string, said: Pick<Message, "what" | "of" | "lines">, about?: string): void {
    this.#held.trouble(id, said, about);
  }
  write(id: string, level: "info" | "warning" | "error", text: string): void {
    this.#held.write(id, level, text);
  }
  /** Stores all of what one call did, or none of it. */
  store(...given: Parameters<Calls["store"]>): void {
    this.#calls.store(...given);
  }

  // The lifecycle.

  switched(id: string): void {
    this.#life.switched(id);
  }
  restarted(): void {
    this.#life.restarted();
  }
  quieten(): void {
    this.#health.quieten();
  }
  box(id: string): Box | null {
    return this.#life.box(id);
  }
  stop(): Promise<void> {
    return this.#life.stop();
  }

  // What comes from outside.

  heard(id: string, order: EndedOrder): void {
    this.#todos.heard(id, order);
  }
  cameOf(id: string, request: string): Promise<[ok: boolean, text: string]> {
    return this.#todos.cameOf(id, request);
  }

  /** A command the owner signed: whether it was done, and what there is to say of it. */
  async command(
    request: string,
    id: string,
    name: string,
    value: Extract<OwnerRequest, { kind: "command" }>["value"],
  ): Promise<[ok: boolean, text: string]> {
    const run = this.#held.get(id);
    const m = run && run.data.manifest;
    const buttons = m ? buttonsOf(m) : {};
    const own = Object.hasOwn(buttons, name);
    if (run !== null && m !== null && (own || name === CALL_NOW)) {
      const asked =
        Object.hasOwn(run.data.cameOf ?? {}, request) ||
        run.data.todo.some((t) => t[2] === request);
      if (!asked) {
        if (run.state !== "running") return [false, "它现在没有运行，不能执行"];
        if (!own) {
          const why = this.#todos.again(id, m, request);
          if (why) return [false, why];
          return this.cameOf(id, request);
        }
        const input = value ?? {};
        const wants = buttons[name]!.input;
        for (const word of new Set([...Object.keys(wants), ...Object.keys(input)])) {
          if (!Object.hasOwn(wants, word)) return [false, `这个按钮不要 ${word}`];
          if (!Object.hasOwn(input, word)) return [false, `没有说“${wants[word]!.label}”是多少`];
          if (!inRange(wants[word]!, input[word]))
            return [false, `“${wants[word]!.label}”的这个值不在允许的范围里`];
        }
        this.#todos.give(id, { ...input, type: name }, request);
      }
      return this.cameOf(id, request);
    }
    const why = this.#platformCommand(id, name);
    return [!why, why];
  }

  #platformCommand(id: string, name: string): string {
    const { store } = this.#held;
    const run = this.#held.get(id);
    if (run === null) return "引擎没有这个策略";
    if (name === "pauseOpen" || name === "resumeOpen") {
      const moved =
        store.move(store.the("opensSwitch", id), name === "pauseOpen" ? "PAUSE" : "RESUME") !==
        null;
      return moved ? "" : "已经是这样了";
    }
    if (name === "takeOff") return this.#life.takeOff(id);
    if (name === "start") return this.#life.start(id);
    return "这个策略没有这个指令";
  }

  /** All of them or none: they were signed as one. */
  setParams(id: string, given: Record<string, string | number>): string {
    const { store, orders } = this.#held;
    const run = this.#held.get(id);
    if (run === null) return "引擎没有这个策略";
    const m = run.data.manifest;
    const params = paramsOf(m);
    for (const [name, value] of Object.entries(given)) {
      if (!Object.hasOwn(params, name)) return `这个策略没有参数 ${name}`;
      if (!inRange(params[name]!, value)) return `“${params[name]!.label}”的这个值不在允许的范围里`;
    }
    store.tx(() => {
      Object.assign(run.data.params, given);
      store.save(run);
      this.report(run);
    });
    const labels = Object.keys(given).map((name) => `“${params[name]!.label}”`);
    orders.withdraw({ strategy: id }, `你改了参数${labels.join("、")}`);
    this.#todos.give(id, { type: "set", changed: Object.keys(given) });
    return "";
  }

  setKeys(id: string, chosen: Chosen): string {
    const { store, orders, keys } = this.#held;
    const found = this.#held.get(id);
    if (found === null) return "引擎没有这个策略";
    const why = keys.problem(found.data.manifest, chosen);
    if (why) return why;
    // What was proposed is to be signed with the key before.
    orders.withdraw({ strategy: id }, "你换了密钥");
    store.tx(() => {
      const run = this.#held.the(id);
      run.data.keys = chosen;
      store.save(run);
      this.report(run);
    });
    return "";
  }

  /** The strategies on this key, whether they run or not. */
  onKey(id: string): Run[] {
    const runs = this.#held.store.all("strategyRun");
    return runs.filter((r) => Object.values(r.data.keys).includes(id));
  }
  /** The names of those that run on it. */
  withKey(id: string): string[] {
    const running = this.onKey(id).filter((r) => r.state !== "off");
    return running.map((r) => r.data.manifest.name);
  }

  /** What an agent said to the strategy. Returns why it is not heard, or an empty text. */
  tell(id: string, sender: string, action: string, message: Record<string, unknown>): string {
    const run = this.#held.get(id);
    if (run === null || run.state !== "running") return "this strategy is not running";
    const m = run.data.manifest;
    if (!heard(m).includes(action)) {
      const may = heard(m).join(", ");
      return may
        ? `it hears an agent only by these actions: ${may}`
        : "this strategy hears no agent";
    }
    if (run.data.todo.length >= 20) return "it has not caught up with what it was told before";
    this.#todos.give(id, { type: action, from: sender, message });
    return "";
  }
}
