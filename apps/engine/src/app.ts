// The engine put together: one process, one thread, connecting out and opening no port.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SyncAnswer, SyncBody } from "@sunshine/shared/records";
import type { Config } from "./config.ts";
import { Desk } from "./desk.ts";
import { Keys } from "./keys.ts";
import { Notices } from "./notify.ts";
import { Orders } from "./orders.ts";
import { checkOwner } from "./owner.ts";
import { Runs } from "./runs.ts";
import { Seal } from "./seal.ts";
import { Store } from "./store.ts";
import type { CommandData } from "./things.ts";
import { logger, messageOf, nameOf, NoAnswer, sleep, Tasks } from "./util.ts";
import { capabilitiesFor } from "./capabilities.ts";
import { resolve, Venue, venuesFor, Web, type Http, type Resolve, type Venues } from "./venue.ts";
import { Versions } from "./versions.ts";
import { markOf } from "./watchdog.ts";

const log = logger("engine");
const MOST_UPLOADS = 300;
const MOST_BYTES = 700_000;

export class Engine {
  readonly config: Config;
  readonly store: Store;
  readonly notices: Notices;
  readonly venues: Venues;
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

  constructor(
    config: Config,
    http: Http = fetch,
    now: () => Date = () => new Date(),
    find: Resolve = resolve,
  ) {
    const data = config.prepare();
    this.config = config;
    this.#http = http;
    this.store = new Store(join(data, "engine.db"), now);
    this.#seal = new Seal(join(data, "seal.key"));
    this.venues = venuesFor((id) => new Venue(id, config, http, now, this.#tasks.signal));
    const { store, venues } = this;
    const web = new Web(config, http, now, this.#tasks.signal, find);
    const capabilities = capabilitiesFor(venues, web);
    this.notices = new Notices(store);
    this.keys = new Keys(store, this.#seal, this.notices, venues);
    this.versions = new Versions(store, config, this.keys);
    this.orders = new Orders(
      store,
      config,
      this.#seal,
      this.notices,
      this.keys,
      venues,
      capabilities,
    );
    this.runs = new Runs(
      store,
      config,
      this.versions,
      this.orders,
      this.notices,
      this.keys,
      capabilities,
    );
    this.desk = new Desk(
      store,
      config,
      this.versions,
      this.runs,
      this.orders,
      this.notices,
      this.keys,
      () => this.report(),
    );
    this.versions.switched = (id) => this.runs.switched(id);
    this.versions.redrawn = (id) => this.runs.redrawn(id);
    this.versions.failed = (id, text) => this.runs.write(id, "error", text);
    this.versions.submitted = (id, what, author, note) =>
      this.notices.say("code", {
        ...{ tone: "review", what: "待审核", of: what, lines: [] },
        quote: { from: `${author} 的说明`, text: note },
        open: { label: "去审核", path: `/versions/${id}` },
      });
    this.versions.withdrawn = (name) => {
      this.orders.withdraw({ strategy: name }, "策略换了版本");
    };
    this.keys.used = (id, going) => this.#keyUsed(id, going);
    this.keys.changed = (id) => this.runs.keyChanged(id);
    this.orders.ended = (id, order) => this.runs.orderEnded(id, order);
    this.orders.changed = () => this.report();
  }

  #keyUsed(id: string, going: Set<string>): string {
    const names = this.runs.withKey(id);
    if (names.length) return `${names.join("、")} 还在用它，先给它换一把`;
    // An open order was made for this trade key; to look one up, any key of its account will do.
    const k = this.store.get("exchange_key", id);
    if (k === null || k.state === "dead" || !this.orders.needsKey(id)) return "";
    if (k.data.role === "read" && this.keys.another(id, going)) return "";
    return "还有订单或持仓要用它查询，等它们结束";
  }

  // The link to the frontend.

  report(): void {
    this.store.report("engine", {
      stop: this.store.the("emergency_stop", "engine").state,
      demo: this.config.demo,
      seal_key: this.#seal.public,
      version: "3",
      owner: this.config.owner.map((k) => k.credential_id),
    });
  }

  /** One exchange with the frontend. False when it did not take place. */
  async sync(): Promise<boolean> {
    const uploads = this.store.takeUploads(MOST_UPLOADS, MOST_BYTES);
    const body: SyncBody = { after: this.store.lastPackage(), uploads };
    let answer: SyncAnswer;
    try {
      const r = await this.#http(`${this.config.url}/engine/sync`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "content-type": "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.any([this.#tasks.signal, AbortSignal.timeout(20_000)]),
      });
      if (r.status !== 200) throw new NoAnswer(`the frontend answered ${r.status}`);
      answer = (await r.json()) as SyncAnswer;
      if (!Array.isArray(answer.packages) || !Array.isArray(answer.requests))
        throw new NoAnswer("the frontend answered something else");
    } catch (e) {
      if (this.#tasks.signal.aborted) return false;
      const what =
        e instanceof NoAnswer ? messageOf(e) : ((e as { code?: string }).code ?? nameOf(e));
      log.warn(`sync: ${what}`);
      this.store.uploads("ERROR");
      return false;
    }
    this.store.uploads("CONFIRMED");
    for (const p of answer.packages) {
      await this.versions.receive(p);
      this.turned();
    }
    for (const r of answer.requests) {
      await this.desk.take(r as Omit<CommandData, "answer">);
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
    if (this.store.get("emergency_stop", "engine") === null)
      this.store.create("emergency_stop", "engine", {});
    this.report();
    this.orders.restarted();
    this.keys.restarted();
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
      const ok = await this.sync().catch((e: unknown) => {
        if (!this.#tasks.signal.aborted) log.error("sync", e);
        return false;
      });
      this.backoff = ok ? 0 : Math.min(15, Math.max(1, this.backoff * 2));
      if (this.#tasks.signal.aborted) return;
      const busy = ok && this.store.waitingUploads() > 0;
      await sleep(busy ? 0.1 : this.config.pace.sync + this.backoff, this.#tasks.signal);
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
    this.#every(1, "expire", () => this.orders.expire());
    this.#every(300, "remind", () => this.keys.remind());
    this.#every(300, "recheck", () => this.keys.recheck());
    this.#every(60, "beat", () => this.beat());
  }

  /** Ends it as a power cut would: from the first line on nothing more is stored or said. */
  async close(): Promise<void> {
    this.store.close();
    await Promise.all([this.#tasks.stop(), this.desk.stop(), this.runs.stop(), this.orders.stop()]);
  }
}
