// The engine put together: one process, one thread, connecting out and opening no port.
import { join } from "node:path";
import type { VenueManifest } from "@sunshine/shared/package";
import type { SyncAnswer, SyncBody } from "@sunshine/shared/records";
import { Box } from "./box.ts";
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
import { Venue, type Http } from "./venue.ts";
import { Versions } from "./versions.ts";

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
  readonly #http: Http;
  readonly #seal: Seal;
  readonly #tasks = new Tasks("engine");
  readonly #venues = new Map<string, Promise<Venue>>();

  constructor(config: Config, http: Http = fetch, now: () => Date = () => new Date()) {
    const data = config.prepare();
    this.config = config;
    this.#http = http;
    this.store = new Store(join(data, "engine.db"), now);
    this.#seal = new Seal(join(data, "seal.key"));
    const venue = (name: string): Promise<Venue> => this.venue(name);
    const version = (id: string): Promise<Venue> => this.venueVersion(id);
    const { store } = this;
    this.notices = new Notices(store, config);
    this.keys = new Keys(store, this.#seal, this.notices, venue);
    this.versions = new Versions(store, this.keys);
    this.orders = new Orders(store, config, this.#seal, this.notices, this.keys, venue, version);
    this.runs = new Runs(store, config, this.versions, this.orders, this.notices, this.keys, venue);
    this.desk = new Desk(
      store,
      config,
      this.versions,
      this.runs,
      this.orders,
      this.notices,
      this.keys,
      version,
      () => this.report(),
    );
    this.versions.switched = (id) => this.runs.switched(id);
    this.versions.submitted = (id, what, author, note) =>
      this.notices.say("code", `${author} 提交了 ${what}，等你审核：${note}`, {
        page: `/versions/${id}`,
        asks: true,
      });
    this.versions.withdrawn = (name, type) => this.#withdrawn(name, type);
    this.keys.used = (id, going) => this.#keyUsed(id, going);
    this.keys.changed = (id) => this.runs.keyChanged(id);
    this.orders.ended = (id, order) => this.runs.orderEnded(id, order);
    this.orders.changed = () => this.report();
  }

  #withdrawn(name: string, type: string): void {
    if (type !== "venue") return void this.orders.withdraw({ strategy: name }, "策略换了版本");
    const gone = this.orders.withdraw({ venue: name }, "交易所包换了版本");
    if (gone)
      this.notices.say("order", `交易所包换了版本，${gone} 张还没签名的单作废了`, {
        page: "/orders",
      });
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

  // Venues, each package's code in a process of its own.

  async venue(name: string): Promise<Venue> {
    const version = this.versions.current(name);
    if (version === null) throw new NoAnswer(`no approved version of the venue ${name}`);
    return this.venueVersion(version);
  }

  async venueVersion(version: string): Promise<Venue> {
    let starting = this.#venues.get(version);
    // Forgotten once it fell or did not start, so the next to ask starts it again.
    if (starting === undefined) {
      starting = this.#start(version);
      this.#venues.set(version, starting);
      const forget = (): void => {
        if (this.#venues.get(version) === starting) this.#venues.delete(version);
      };
      starting.then((venue) => venue.box.over.then(forget), forget);
    }
    try {
      return await starting;
    } catch (e) {
      throw new NoAnswer(
        `the venue package ${version} does not run: ${messageOf(e).slice(0, 300)}`,
      );
    }
  }
  async #start(version: string): Promise<Venue> {
    const manifest = this.versions.manifest(version) as VenueManifest;
    const box = await Box.start("venue", this.versions.files(version), this.config);
    const { signal } = this.#tasks;
    return new Venue(this.config, this.#http, version, manifest, box, this.store.now, signal);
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
    for (const p of answer.packages) await this.versions.receive(p);
    for (const r of answer.requests) await this.desk.take(r as Omit<CommandData, "answer">);
    return true;
  }

  // Running.

  /** What a restart means, before anything new is taken. */
  async begin(): Promise<void> {
    await checkOwner(this.config);
    this.store.uploads("RESTARTED");
    if (this.store.get("emergency_stop", "engine") === null)
      this.store.create("emergency_stop", "engine", {});
    this.report();
    this.orders.restarted();
    this.keys.restarted();
    this.versions.restarted();
    this.runs.restarted();
    await this.desk.restarted();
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
    this.#every(300, "recheck", () => this.keys.recheck());
    this.#every(60, "beat", () => this.beat());
  }

  /** Ends it as a power cut would: from the first line on nothing more is stored or said. */
  async close(): Promise<void> {
    this.store.close();
    await Promise.all([
      this.#tasks.stop(),
      this.desk.stop(),
      this.runs.stop(),
      this.orders.stop(),
      ...[...this.#venues.values()].map((v) =>
        v.then(
          (venue) => venue.box.stop(),
          () => {},
        ),
      ),
    ]);
  }
}
