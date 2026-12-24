// What the owner asked, taken once each and answered.
import {
  ANSWERED_HERE,
  needsPasskey,
  OwnerRequest,
  Telling,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Config } from "./config.ts";
import type { Keys } from "./keys.ts";
import type { Notices } from "./notify.ts";
import type { Orders } from "./orders.ts";
import { signedByOwner } from "./owner.ts";
import type { Runs } from "./runs.ts";
import type { Store } from "./store.ts";
import type { CommandData, Thing } from "./things.ts";
import { logger, messageOf, NoAnswer, Stopped, Tasks } from "./util.ts";
import type { Versions } from "./versions.ts";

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
  readonly #notices: Notices;
  readonly #keys: Keys;
  readonly #tryVenue: (version: string) => Promise<unknown>;
  readonly #changed: () => void;
  readonly #tasks = new Tasks("engine.desk");

  constructor(
    store: Store,
    config: Config,
    versions: Versions,
    runs: Runs,
    orders: Orders,
    notices: Notices,
    keys: Keys,
    tryVenue: (version: string) => Promise<unknown>,
    changed: () => void,
  ) {
    this.#store = store;
    this.#config = config;
    this.#versions = versions;
    this.#runs = runs;
    this.#orders = orders;
    this.#notices = notices;
    this.#keys = keys;
    this.#tryVenue = tryVenue;
    this.#changed = changed;
  }

  async take(given: Omit<CommandData, "answer">): Promise<void> {
    const { request, assertion, sealed } = given;
    const known = this.#store.get("command", request.id);
    if (known === null) {
      const data = { request, assertion, sealed, answer: "" };
      await this.#start(this.#store.create("command", request.id, data));
    } else if (known.state !== "received") this.#answer(known);
  }

  async restarted(): Promise<void> {
    for (const c of this.#store.all("command", "received")) {
      this.#store.move(c, "RESTARTED");
      await this.#start(c);
    }
  }

  /** One request after the other, but a strategy at work on a command holds up no other. */
  async #start(c: Thing<"command">): Promise<void> {
    if (c.data.request.kind !== "command") return this.#run(c);
    void this.#tasks.run(`command ${c.id}`, () => this.#run(c));
  }

  stop(): Promise<void> {
    return this.#tasks.stop();
  }

  async #run(c: Thing<"command">): Promise<void> {
    const { request: given, assertion, sealed } = c.data;
    const request = read(given);
    let event = "INVALID";
    let why: string;
    if (!(Date.parse(given.expires_at) > this.#store.now().getTime()))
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
        [ok, why] = await this.act(request, sealed);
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

  /** Does what was asked. */
  async act(r: Request, sealed: Sealed | null): Promise<Outcome> {
    if (r.kind === "command") return this.#runs.command(r.id, r.target, r.name, r.value);
    const why = await this.#do(r, sealed);
    return [!why, why];
  }

  /** Why it was not done, or an empty text. */
  async #do(r: Exclude<Request, { kind: "command" }>, sealed: Sealed | null): Promise<string> {
    switch (r.kind) {
      case "sign_order":
        return this.#orders.sign(r, sealed);
      case "reject_order":
        return this.#orders.reject(r.target);
      case "approve":
        return (
          (await this.#cannotStart(r.target, r.hash)) ||
          this.#versions.decide(r.target, "APPROVED", r.hash, r.keys)
        );
      case "roll_back":
        return this.#versions.decide(r.target, "ROLL_BACK", r.hash);
      case "reject_version":
        return this.#versions.drop(r.target, "REJECTED");
      case "ban":
        return this.#versions.drop(r.target, "BANNED");
      case "add_key":
        return this.#keys.add(r, sealed);
      case "set_params":
        return this.#runs.setParams(r.target, r.params);
      case "set_keys":
        return this.#runs.setKeys(r.target, r.keys);
      case "rename":
        return this.#keys.rename(r.target, r.name);
      case "remove_key":
        return this.#keys.remove(r.target);
      case "tell":
        return this.#runs.tell(r.target, r.from, r.message);
      case "stop":
      case "lift":
        return this.#stop(r.kind);
      default:
        return "引擎不认识这个请求";
    }
  }

  /** A venue nobody can use takes every strategy on it down, so it has to start first. */
  async #cannotStart(id: string, hash: string): Promise<string> {
    const t = this.#store.get("package_version", id);
    if (t === null || this.#store.package(id)?.hash !== hash) return "";
    if (t.data.type !== "venue" || t.state !== "submitted" || this.#versions.fault(t)) return "";
    try {
      await this.#tryVenue(id);
      return "";
    } catch (e) {
      if (!(e instanceof NoAnswer)) throw e;
      log.warn(`${id} does not start: ${messageOf(e)}`);
      return "这个版本启动不了，没有切换。引擎日志里有详情";
    }
  }

  #stop(kind: "stop" | "lift"): string {
    const stop = this.#store.the("emergency_stop", "engine");
    if (this.#store.move(stop, kind === "stop" ? "STOP" : "LIFT") === null) return "已经是这样了";
    if (kind === "stop") this.#orders.stopped();
    else this.#orders.lifted();
    this.#notices.say(
      "alert",
      kind === "stop" ? "紧急停止：引擎不再发送任何订单" : "已解除紧急停止",
    );
    this.#changed();
    return "";
  }
}
