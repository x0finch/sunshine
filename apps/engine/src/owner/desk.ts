// What the owner asked, taken once each and answered.
import {
  ANSWERED_HERE,
  needsPasskey,
  OwnerRequest,
  Telling,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Config } from "../config.ts";
import type { Keys } from "../keys/keys.ts";
import type { Orders } from "../orders/orders.ts";
import { signedByOwner } from "./owner.ts";
import type { Runs } from "../runs/runs.ts";
import type { Store } from "../store/store.ts";
import type { CommandData, Thing } from "../store/things.ts";
import { logger, Stopped, Tasks } from "../util.ts";
import type { Versions } from "../versions/versions.ts";

const log = logger("engine.desk");
type Request = OwnerRequest | Telling;
/** Whether it was done, and what there is to say of it. */
type Outcome = [ok: boolean, text: string];

/** What is asked, when the engine knows it and it is for the engine to do. */
function read(given: unknown): Request | null {
  const asked = OwnerRequest.safeParse(given);
  if (asked.success) return ANSWERED_HERE.has(asked.data.kind) ? null : asked.data;
  // Said by an agent, not asked by the owner: a strategy hears it, and nothing else may follow.
  return Telling.safeParse(given).data ?? null;
}

export class Desk {
  readonly #store: Store;
  readonly #config: Config;
  readonly #versions: Versions;
  readonly #runs: Runs;
  readonly #orders: Orders;
  readonly #keys: Keys;
  readonly #tasks = new Tasks("engine.desk");

  constructor(
    store: Store,
    config: Config,
    versions: Versions,
    runs: Runs,
    orders: Orders,
    keys: Keys,
  ) {
    this.#store = store;
    this.#config = config;
    this.#versions = versions;
    this.#runs = runs;
    this.#orders = orders;
    this.#keys = keys;
  }

  async take(given: Omit<CommandData, "answer">): Promise<void> {
    const { request, assertion, sealed, before } = given;
    const known = this.#store.get("command", request.id);
    if (known === null) {
      const data = { request, assertion, sealed, answer: "", before: before === true };
      await this.#start(this.#store.create("command", request.id, data));
    } else if (known.state !== "received") this.#answer(known);
  }

  /** Takes up what was not done; `turned` is called after each. */
  async restarted(turned: () => void): Promise<void> {
    for (const c of this.#store.all("command", "received")) {
      // Taken by an engine before this one, which may have done it: an order is looked up, never
      // sent again.
      this.#store.move(c, "RESTARTED", {}, { before: true });
      await this.#start(c);
      turned();
    }
  }

  /** One request after the other, but neither a strategy at work on a command, a new version that is
   * tried out nor an order that is checked holds up another, least of all the emergency stop. */
  async #start(c: Thing<"command">): Promise<void> {
    if (!["command", "approve", "rollBack", "signOrder"].includes(c.data.request.kind))
      return this.#run(c);
    void this.#tasks.run(`command ${c.id}`, () => this.#run(c));
  }

  stop(): Promise<void> {
    return this.#tasks.stop();
  }

  async #run(c: Thing<"command">): Promise<void> {
    const { request: given, assertion, sealed, before } = c.data;
    const request = read(given);
    let event = "INVALID";
    let why: string;
    // A signature an engine before may have sent is looked up however late: looking up sends nothing.
    const lookedUp = before === true && given.kind === "signOrder";
    if (!lookedUp && !(Date.parse(given.expiresAt) > this.#store.now().getTime()))
      [event, why] = ["EXPIRED", "引擎收到时已经过期"];
    else if (request === null) why = "引擎不认识这个请求";
    else if (
      request.kind !== "tell" &&
      needsPasskey(request.kind) &&
      !(await signedByOwner(given, assertion, this.#config))
    ) {
      log.error(`request ${c.id} (${request.kind}) is not signed by the owner`);
      why = "引擎没有认出管理员的通行密钥";
    } else {
      let ok = false;
      try {
        [ok, why] = await this.act(request, sealed, before === true);
      } catch (e) {
        // Done or not, it is told after the restart.
        if (e instanceof Stopped) throw e;
        log.error(`request ${c.id} (${request.kind})`, e);
        why = "引擎处理时出错了，日志里有详情";
      }
      if (ok) event = "DONE";
    }
    // What the phone sealed is needed no more once the request was answered.
    this.#store.move(c, event, {}, { answer: why, sealed: null, assertion: null });
    this.#answer(c);
  }

  #answer(c: Thing<"command">): void {
    const { answer } = c.data;
    this.#store.report("answer", { id: c.id, ok: c.state === "applied", text: answer });
  }

  /** Does what was asked. `before`: an engine before this one was handed it, and may have done it. */
  async act(r: Request, sealed: Sealed | null, before = false): Promise<Outcome> {
    if (r.kind === "command") return this.#runs.command(r.id, r.target, r.name, r.value);
    const why = await this.#do(r, sealed, before);
    return [!why, why];
  }

  /** Why it was not done, or an empty text. What else an engine before may have done is done again:
   * each of those is as it is however often it is done. */
  async #do(
    r: Exclude<Request, { kind: "command" }>,
    sealed: Sealed | null,
    before: boolean,
  ): Promise<string> {
    switch (r.kind) {
      case "signOrder":
        return this.#orders.sign(r, sealed, before);
      case "rejectOrder":
        return this.#orders.reject(r.target);
      case "approve":
        return this.#versions.decide(r.target, "APPROVED", r.hash, r.keys);
      case "rollBack":
        return this.#versions.decide(r.target, "ROLL_BACK", r.hash);
      case "rejectVersion":
        return this.#versions.drop(r.target, "REJECTED");
      case "ban":
        return this.#versions.drop(r.target, "BANNED");
      case "addKey":
        return this.#keys.add(r, sealed);
      case "useKey":
        return this.#keys.use(r, sealed);
      case "setParams":
        return this.#runs.setParams(r.target, r.params);
      case "setKeys":
        return this.#runs.setKeys(r.target, r.keys);
      case "rename":
        return this.#keys.rename(r.target, r.name);
      case "removeKey":
        return this.#keys.remove(r.target);
      case "tell":
        return this.#runs.tell(r.target, r.from, r.action ?? "", r.message);
      case "stop":
      case "lift":
        return this.#stop(r.kind);
      default:
        return "引擎不认识这个请求";
    }
  }

  #stop(kind: "stop" | "lift"): string {
    const stop = this.#store.the("emergencyStop", "engine");
    const moved = this.#store.move(stop, kind === "stop" ? "STOP" : "LIFT");
    return moved === null ? "已经是这样了" : "";
  }
}
