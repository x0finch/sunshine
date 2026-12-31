// The engine put together: one process, one thread, connecting out and opening no port.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { capabilityOf } from "@sunshine/capabilities/tools";
import type { SyncAnswer, SyncBody } from "@sunshine/shared/records";
import { Box, type StartBox } from "./box/box.ts";
import type { Config } from "./config.ts";
import { Desk } from "./owner/desk.ts";
import { Keys } from "./keys/keys.ts";
import { Notices } from "./notify.ts";
import { Orders } from "./orders/orders.ts";
import { checkOwner } from "./owner/owner.ts";
import { Runs } from "./runs/runs.ts";
import { Seal } from "./keys/seal.ts";
import { Store } from "./store/store.ts";
import type { CommandData } from "./store/things.ts";
import { Bell, logger, messageOf, nameOf, NoAnswer, sleep, Tasks } from "./util.ts";
import { Capabilities } from "./capabilities/capabilities.ts";
import { Door, resolve, type Http, type Resolve } from "./door.ts";
import { Line, type Dial } from "./line.ts";
import { NoSession, Pass } from "./pass.ts";
import { listen } from "./listeners.ts";
import { Versions } from "./versions/versions.ts";
import { markOf } from "./watchdog.ts";

const log = logger("engine");
const MOST_UPLOADS = 300;
const MOST_BYTES = 700_000;

export class Engine {
  readonly config: Config;
  readonly store: Store;
  readonly notices: Notices;
  readonly keys: Keys;
  readonly versions: Versions;
  readonly orders: Orders;
  readonly runs: Runs;
  readonly desk: Desk;
  /** How much longer than usual it waits before it calls the frontend again. */
  backoff = 0;
  /** Called again and again while it goes on; see watchdog.ts. */
  turned: () => void = () => {};
  readonly #http: Http;
  readonly #seal: Seal;
  readonly #tasks = new Tasks("engine");
  /** Its session with the frontend, which its calls and its line come with. */
  readonly pass: Pass;
  /** Its line to the frontend, over which it hears that there is something to fetch. */
  readonly line: Line;
  /** Rings when there is a reason to call the frontend now: it said so, or there is something to
   * tell it. */
  readonly #call = new Bell();

  constructor(
    config: Config,
    http: Http = fetch,
    now: () => Date = () => new Date(),
    find: Resolve = resolve,
    /** Only a test on a machine that refuses the kernel's confinement runs package code without it. */
    confined = true,
    /** How a line to the frontend is opened; Bun's WebSocket where nothing else is said. */
    dial?: Dial,
  ) {
    const data = config.prepare();
    this.config = config;
    this.#http = http;
    this.store = new Store(join(data, "engine.db"), now);
    this.#seal = new Seal(join(data, "seal.key"));
    const { signal } = this.#tasks;
    const { store } = this;
    const door = new Door(http, now, signal, find);
    const start: StartBox = (files) => Box.start(files, config, confined);
    this.notices = new Notices(store);
    this.keys = new Keys(store, this.#seal, door);
    this.versions = new Versions(store, config, this.keys, start);
    this.orders = new Orders(store, config, this.#seal, this.keys);
    this.runs = new Runs(
      store,
      config,
      this.versions,
      this.orders,
      this.notices,
      this.keys,
      new Capabilities(door, this.keys),
      start,
    );
    this.desk = new Desk(store, config, this.versions, this.runs, this.orders, this.keys);
    this.keys.used = (id, going) => this.#keyUsed(id, going);
    store.reported = () => this.#call.ring();
    const heard = {
      nudged: () => this.#call.ring(),
      asked: (id: string) => this.runs.show(id, "asked"),
      glanced: (ids: string[]) => ids.forEach((id) => this.runs.show(id, "glanced")),
    };
    this.pass = new Pass(config, http, signal);
    this.line = new Line(config, this.pass, heard, signal, dial);
    listen(this);
  }

  #keyUsed(id: string, going: Set<string>): string {
    const names = this.runs.withKey(id);
    if (names.length) return `${names.join("、")} 还在用它，先给它换一把`;
    // An open order is to be signed with this very key; to look one up, any of its sort and account will do.
    const k = this.store.get("exchangeKey", id);
    if (k === null || k.state === "dead" || !this.orders.needsKey(id)) return "";
    if (this.keys.signing(k) === "auto" && this.keys.another(id, going)) return "";
    return "还有订单或持仓要用它查询，等它们结束";
  }

  // The link to the frontend.

  report(): void {
    this.store.report("engine", {
      stop: this.store.the("emergencyStop", "engine").state,
      sealKey: this.#seal.public,
      version: "3",
      owner: this.config.owner.map((k) => k.credentialId),
    });
  }

  /** One exchange with the frontend. False when it did not take place. */
  async sync(): Promise<boolean> {
    const uploads = this.store.takeUploads(MOST_UPLOADS, MOST_BYTES);
    const body: SyncBody = { after: this.store.lastPackage(), uploads };
    let answer: SyncAnswer;
    try {
      const session = await this.pass.held();
      const r = await this.#http(`${this.config.url}/engine/sync`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.any([this.#tasks.signal, AbortSignal.timeout(20_000)]),
      });
      // Its session is over: the next call shows the credential again.
      if (r.status === 401) this.pass.refused(session);
      if (r.status !== 200) throw new NoAnswer(`the frontend answered ${r.status}`);
      answer = (await r.json()) as SyncAnswer;
      if (!Array.isArray(answer.packages) || !Array.isArray(answer.requests))
        throw new NoAnswer("the frontend answered something else");
    } catch (e) {
      if (this.#tasks.signal.aborted) return false;
      const said = e instanceof NoAnswer || e instanceof NoSession;
      const what = said ? messageOf(e) : ((e as { code?: string }).code ?? nameOf(e));
      log.warn(`sync: ${what}`);
      this.store.uploads("ERROR");
      return false;
    }
    this.store.uploads("CONFIRMED");
    // What cannot be taken holds up nothing else: a request may be the emergency stop.
    for (const p of answer.packages) {
      try {
        await this.versions.receive(p);
      } catch (e) {
        log.error("a version could not be taken, and those after it wait", e);
        break;
      }
      this.turned();
    }
    for (const r of answer.requests) {
      try {
        await this.desk.take(r as Omit<CommandData, "answer">);
      } catch (e) {
        log.error("a request could not be taken", e);
      }
      this.turned();
    }
    return true;
  }

  // Running.

  /** What a restart means, before anything new is taken. */
  async begin(): Promise<void> {
    await checkOwner(this.config);
    this.store.uploads("RESTARTED");
    const mark = markOf(this.config.data);
    if (existsSync(mark)) {
      this.notices.say("alert", {
        ...{ tone: "bad", what: "引擎卡死，已经自动重启", of: "", quote: null, open: null },
        lines: ["已经发出的单会先查询，不会重发"],
      });
      rmSync(mark);
    }
    if (this.store.get("emergencyStop", "engine") === null)
      this.store.create("emergencyStop", "engine", {});
    this.report();
    this.keys.restarted();
    this.orders.restarted((capability) => capabilityOf(capability) !== null);
    this.versions.restarted();
    this.runs.restarted();
    await this.desk.restarted(() => this.turned());
  }

  #every(seconds: number, name: string, work: () => unknown): void {
    void this.#tasks.run(name, async () => {
      for (;;) {
        try {
          await work();
        } catch (e) {
          if (this.#tasks.signal.aborted) return;
          log.error(name, e);
        }
        await sleep(seconds, this.#tasks.signal);
      }
    });
  }

  async #keepSyncing(): Promise<void> {
    for (;;) {
      this.turned();
      // Taken before the call: what comes up while it is on its way is a reason for the next.
      const rung = this.#call.next;
      const ok = await this.sync().catch((e: unknown) => {
        if (!this.#tasks.signal.aborted) log.error("sync", e);
        return false;
      });
      this.backoff = ok ? 0 : Math.min(15, Math.max(1, this.backoff * 2));
      if (this.#tasks.signal.aborted) return;
      const busy = ok && this.store.waitingUploads() > 0;
      if (busy) await sleep(0.1, this.#tasks.signal);
      else await this.#rest(ok ? rung : null);
    }
  }

  /** Waits for the next call: until there is a reason for it, and no longer than the engine goes
   * without asking. A frontend that did not answer is asked again soon, on its line or not, and for
   * no reason sooner: what waits there may be the emergency stop. While it waits it goes on giving
   * its sign of life, or the watchdog would take a quiet engine for one that hangs. */
  async #rest(rung: Promise<void> | null): Promise<void> {
    const { sync, linked, alive } = this.config.pace;
    const pace = rung !== null && this.line.up ? linked : sync;
    let rang = false;
    void rung?.then(() => (rang = true));
    for (let left = pace + this.backoff; left > 0 && !rang; left -= alive) {
      this.turned();
      const clock = new AbortController();
      const signal = AbortSignal.any([this.#tasks.signal, clock.signal]);
      const due = sleep(Math.min(left, alive), signal);
      // Ended by the reason that came first, it has nobody waiting for it.
      due.catch(() => {});
      await (rung === null ? due : Promise.race([rung, due]));
      clock.abort();
    }
  }

  /** The dead-man's switch. */
  async beat(): Promise<void> {
    if (!this.config.heartbeatUrl) return;
    try {
      await this.#http(this.config.heartbeatUrl, {
        signal: AbortSignal.any([this.#tasks.signal, AbortSignal.timeout(10_000)]),
      });
    } catch {
      // Nobody listens; it says so again in a minute.
    }
  }

  /** Starts it; it goes on until it is closed. */
  async run(): Promise<void> {
    await this.begin();
    void this.#tasks.run("sync", () => this.#keepSyncing());
    void this.#tasks.run("line", () => this.line.run());
    this.#every(1, "expire", () => this.orders.expire());
    this.#every(1, "late", () => this.orders.remind());
    this.#every(300, "remind", () => this.keys.remind());
    this.#every(300, "recheck", () => this.keys.recheck());
    this.#every(60, "beat", () => this.beat());
    this.#every(60, "quieten", () => this.runs.quieten());
  }

  /** Ends it as a power cut would: from the first line on nothing more is stored or said. */
  async close(): Promise<void> {
    this.store.close();
    await Promise.all([this.#tasks.stop(), this.desk.stop(), this.runs.stop(), this.orders.stop()]);
  }
}
