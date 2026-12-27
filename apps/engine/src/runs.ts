// Strategies running, each in a process of its own that can fall without the others.
import {
  buttonsOf,
  declared,
  heard,
  inRange,
  kindOf,
  type Manifest,
  paramsOf,
  reads,
  trades,
} from "@sunshine/shared/package";
import type { Message } from "@sunshine/shared/records";
import type { Keys as Chosen, OwnerRequest } from "@sunshine/shared/requests";
import { Box, type Said } from "./box.ts";
import { nextTime, timersOf, firstTimes } from "./clock.ts";
import type { Config } from "./config.ts";
import type { Keys } from "./keys.ts";
import type { Notices } from "./notify.ts";
import type { Orders } from "./orders.ts";
import type { Store } from "./store.ts";
import type { EndedOrder, OrderData, Thing, Todo } from "./things.ts";
import {
  Bell,
  Failed,
  Gone,
  iso,
  logger,
  messageOf,
  nameOf,
  NoAnswer,
  plus,
  Refused,
  sleep,
  Stopped,
  Tasks,
  unless,
} from "./util.ts";
import type { Venues, Web } from "./venue.ts";
import type { Versions } from "./versions.ts";

const log = logger("engine.runs");
/** After this many falls in a row the owner hears of it once more. */
const KEEPS_FALLING = 3;
const MOST_BYTES = 200_000;
/** Of what a strategy does in one call. */
const MOST_DID = 500;
/** Characters of what a strategy says that are told in the first line. */
const FIRST_LINE = 40;
const HOUR = 3600_000;
/** How often a strategy may read in a minute. The four it had so far take 20 at most, and one that
 * reads years of prices once a day some 60; what OKX allows is shared with the orders. */
export const MOST_READS = 300;
/** Points of its history a strategy gets at once. */
const MOST_POINTS = 10_000;
/** Longest it sleeps in one go: the clock may be set meanwhile. */
const LONGEST_SLEEP = 30;
const REDUCE = "reduce";
const ENDED = "order_ended";
const FAULTY = "它的代码出错了，日志里有详情";

type Run = Thing<"strategy_run">;
interface Live {
  task: Promise<void>;
  /** Ends the work this strategy is at, for something else. */
  end: AbortController;
  box: Box | null;
  /** Rings when there is something for the strategy to do before its next tick. */
  wake: Bell;
}

const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

type Withdrawn = { id?: string; kind?: "open"; why: string };
type Action = { type: string } & Record<string, unknown>;
const asTick: [string, unknown[]] = ["tick", []];
const asAction = (type: string, more: object = {}): [string, [Action]] => [
  REDUCE,
  [{ ...more, type }],
];
/** What stands on the overview is one word or figure; anything else is not for it. */
const shownOf = (v: unknown): string | number | boolean | null =>
  typeof v === "string"
    ? v.slice(0, 60)
    : typeof v === "number" || typeof v === "boolean"
      ? v
      : null;

export class Runs {
  readonly #store: Store;
  readonly #config: Config;
  readonly #versions: Versions;
  readonly #orders: Orders;
  readonly #notices: Notices;
  readonly #keys: Keys;
  readonly #venues: Venues;
  readonly #web: Web;
  /** When each strategy read something, within the last minute. */
  readonly #read = new Map<string, number[]>();
  readonly #tasks = new Tasks("engine.runs");
  readonly #live = new Map<string, Live>();
  /** Rings when a command came to something. */
  readonly #came = new Bell();

  constructor(
    store: Store,
    config: Config,
    versions: Versions,
    orders: Orders,
    notices: Notices,
    keys: Keys,
    venues: Venues,
    web: Web,
  ) {
    this.#store = store;
    this.#config = config;
    this.#versions = versions;
    this.#orders = orders;
    this.#notices = notices;
    this.#keys = keys;
    this.#venues = venues;
    this.#web = web;
  }

  #get(id: string): Run | null {
    return this.#store.get("strategy_run", id);
  }
  #the(id: string): Run {
    return this.#store.the("strategy_run", id);
  }

  report(run: Run): void {
    const d = run.data;
    const m = declared(d.manifest);
    const { name } = m;
    const { own, own_label, version, params, keys } = d;
    const report = m.old ? d.report : d.memory;
    this.#store.report("strategy", {
      id: run.id,
      state: run.state,
      opens: this.#store.get("opens_switch", run.id)?.state ?? "open",
      health: this.#store.get("strategy_health", run.id)?.state ?? "well",
      updated_at: d.worked_at ?? "",
      ...{ name, kind: kindOf(m), trades: trades(m) },
      ...{ own, own_label, version, params, report, keys },
      overview: Object.entries(m.state).flatMap(([field, { overview, label, unit }]) =>
        overview ? [{ label, unit, value: shownOf(d.memory[field] ?? d.params[field]) }] : [],
      ),
      funds: d.funds && { ...d.funds, now: d.has },
      // What keeps it from trading although it runs.
      trouble: this.#keys.problem(m, d.keys),
    });
  }

  keyChanged(key: string): string[] {
    const on = this.#store
      .all("strategy_run")
      .filter((r) => r.data.keys.trade === key || r.data.keys.read === key);
    for (const run of on) this.report(run);
    return on.filter((r) => r.state !== "off").map((r) => r.data.manifest.name);
  }

  #move(id: string, event: string): string[] {
    const run = this.#the(id);
    const effects = this.#store.tx(() => {
      const found = this.#store.move(run, event) ?? [];
      this.report(run);
      return found;
    });
    if (effects.includes("notify")) {
      // Said when it first falls and once more when it keeps falling, not every time.
      const { manifest, failures } = run.data;
      const of = manifest.name;
      if (failures === 0)
        this.#trouble(id, { what: "挂了", of, lines: ["引擎正在重启它"] }, `down:${id}`);
      else if (failures === KEEPS_FALLING)
        this.#trouble(id, { what: "重启后还是会挂", of, lines: ["引擎会继续重试"] });
    }
    return effects;
  }

  #trouble(id: string, said: Pick<Message, "what" | "of" | "lines">, about?: string): void {
    const open = { label: "看日志", path: `/strategies/${id}?tab=logs` };
    this.#notices.say("strategy", { ...said, tone: "bad", quote: null, open }, about);
  }

  // The lifecycle. Each of these stores the state first and then does what it asks for.

  /** A version became current: run it, whatever ran before. */
  switched(id: string): void {
    this.#came.ring();
    this.#act(id, this.#move(id, "VERSION_CURRENT"));
    const { manifest, version } = this.#the(id).data;
    this.#notices.say("strategy", {
      ...{ tone: "note", what: `已切换到第 ${version.split("@")[1]} 版`, of: manifest.name },
      ...{ lines: [], quote: null },
      open: { label: "看策略", path: `/strategies/${id}` },
    });
  }

  /** Another version is current of which only the page differs: nothing that runs is touched. */
  redrawn(id: string): void {
    const run = this.#the(id);
    this.report(run);
    this.#notices.say("strategy", {
      ...{ tone: "note", what: `已换上第 ${run.data.version.split("@")[1]} 版的展示` },
      ...{ of: run.data.manifest.name, lines: ["它没有重启"], quote: null },
      open: { label: "看策略", path: `/strategies/${id}` },
    });
  }

  restarted(): void {
    for (const run of this.#store.all("strategy_run"))
      // Still a draft: the version became current just before the engine went down.
      this.#act(
        run.id,
        this.#move(run.id, run.state === "draft" ? "VERSION_CURRENT" : "RESTARTED"),
      );
  }

  #takeOff(id: string): string {
    const effects = this.#move(id, "TAKEN_OFF");
    this.#orders.withdraw({ strategy: id }, "策略下线了");
    this.#act(id, effects);
    return effects.length ? "" : "它已经下线了";
  }

  #start(id: string): string {
    const run = this.#the(id);
    if (run.state !== "off") return "它已经在运行";
    const fault = this.#versions.fault(this.#store.the("package_version", run.data.version));
    const why = fault || this.#keys.problem(declared(run.data.manifest), run.data.keys);
    if (why) return why;
    delete run.data.timers;
    this.#store.save(run);
    this.#act(id, this.#move(id, "VERSION_CURRENT"));
    return "";
  }

  #act(id: string, effects: string[]): void {
    if (effects.includes("start_process") || effects.includes("replace_process"))
      this.#replace(id, (live) => this.#life(id, live));
    else if (effects.includes("wind_down"))
      this.#replace(id, async () => void this.#move(id, "EXITED"));
    else if (effects.includes("start_backoff"))
      this.#replace(id, (live) => this.#backOff(id, live));
  }

  /** Ends what the strategy is at and does `work` instead. */
  #replace(id: string, work: (live: Live) => Promise<void>): void {
    const old = this.#live.get(id);
    old?.end.abort();
    const live: Live = {
      task: Promise.resolve(),
      end: new AbortController(),
      box: old?.box ?? null,
      wake: new Bell(),
    };
    this.#live.set(id, live);
    live.task = this.#tasks.run(
      id,
      async () => {
        await old?.task;
        await live.box?.stop();
        live.box = null;
        await work(live);
      },
      AbortSignal.any([live.end.signal, this.#tasks.signal]),
    );
  }

  async #backOff(id: string, live: Live): Promise<void> {
    const run = this.#the(id);
    run.data.failures += 1;
    this.#store.save(run);
    await sleep(Math.min(300, 2 ** run.data.failures), live.end.signal);
    this.#act(id, this.#move(id, "BACKOFF_ENDED"));
  }

  /** One process from its start to its end. */
  async #life(id: string, live: Live): Promise<void> {
    const signal = live.end.signal;
    let event = "EXITED";
    try {
      const { version, manifest } = this.#the(id).data;
      const m = declared(manifest);
      const timers = timersOf(m);
      const starting = Box.start(this.#versions.files(version), this.#config);
      // Told to end while it starts, it is still to be stopped once it is there.
      starting.then(
        (box) => (signal.aborted || this.#tasks.signal.aborted ? box.stop() : undefined),
        () => {},
      );
      live.box = await unless(signal, starting);
      if (m.old) await this.#call(id, live, "start", []);
      this.#move(id, "HEARTBEAT");
      this.#wind(id, m);
      const seconds = (): number => performance.now() / 1000;
      const began = seconds();
      for (;;) {
        const rung = live.wake.next;
        const next = this.#next(id, timers);
        if (typeof next === "number") {
          const clock = new AbortController();
          const tick = sleep(Math.min(next, LONGEST_SLEEP), clock.signal).catch(() => {});
          await unless(signal, Promise.race([rung, tick]));
          clock.abort();
          continue;
        }
        const todo = typeof next !== "string";
        try {
          if (!todo) await this.#call(id, live, ...(m.old ? asTick : asAction(next)));
          else if (this.#tryFirst(id, next)) await this.#call(id, live, next[0], next[1], true);
        } catch (e) {
          if (!(e instanceof Failed)) throw e;
          if (todo) this.#failFirst(id, e.said ?? FAULTY);
          this.write(id, "error", e.message);
          this.#faulty(id);
        }
        if (seconds() - began > 600) this.#well(id);
      }
    } catch (e) {
      if (e instanceof Stopped || signal.aborted || this.#tasks.signal.aborted) return;
      if (e instanceof Gone) {
        this.write(id, "error", [e.message, ...(live.box?.lastWords ?? [])].join("\n"));
        if (e.message.includes("in time")) event = "BEAT_LOST";
      } else if (e instanceof Failed || e instanceof Refused) this.write(id, "error", e.message);
      else {
        // A fault of the engine's own: without this the strategy would stand still as running.
        log.error(`strategy ${id}`, e);
        this.write(id, "error", `the engine failed: ${nameOf(e)}: ${messageOf(e)}`);
      }
    }
    this.#act(id, this.#move(id, event));
  }

  /** Sets its timers when it was just put on. One of the older form starts them anew each time. */
  #wind(id: string, m: Manifest): void {
    const run = this.#the(id);
    if (run.data.timers !== undefined && !m.old) return;
    run.data.timers = firstTimes(m, this.#store.now());
    this.#store.save(run);
  }

  /** What to do now: the first thing that waits, else the timed action that is due, by its name; or
   * in how many seconds there will be something. What comes at a time of day waits with the rest once
   * it is due, so neither a restart nor a fall loses it. */
  #next(id: string, timers: ReturnType<typeof timersOf>): Todo | string | number {
    const store = this.#store;
    const run = this.#the(id);
    const { todo, timers: times = {} } = run.data;
    const now = store.now();
    const left = (at: string): number => (Date.parse(at) - now.getTime()) / 1000;
    let changed = false;
    for (const [name, t] of Object.entries(timers))
      if ("at" in t && left(times[name]!) <= 0) {
        times[name] = nextTime(t, new Date(times[name]!), now);
        todo.push([...asAction(name), 0]);
        changed = true;
      }
    if (changed) store.save(run);
    const ready = todo.find((t) => t[4] === undefined || left(t[4]) <= 0);
    if (ready) return ready;
    const [soonest] = Object.keys(timers).sort((a, b) => left(times[a]!) - left(times[b]!));
    if (soonest === undefined || left(times[soonest]!) > 0)
      return Math.min(
        LONGEST_SLEEP,
        ...todo.map((t) => left(t[4]!)),
        ...(soonest === undefined ? [] : [left(times[soonest]!)]),
      );
    times[soonest] = nextTime(timers[soonest]!, new Date(times[soonest]!), now);
    store.save(run);
    return soonest;
  }

  /** Shown at once and told at most once an hour: one that fails and works by turns would never be
   * quiet. */
  #faulty(id: string): void {
    const store = this.#store;
    const run = this.#the(id);
    const effects = store.move(store.the("strategy_health", id), "FAILED") ?? [];
    if (effects.length) {
      this.report(run);
      // Often it is the venue that takes the key no more, which is said as what it is.
      if (!this.#tasks.has("recheck")) void this.#tasks.run("recheck", () => this.#keys.recheck());
    }
    const now = store.now();
    const told = run.data.told_faulty_at;
    if (!effects.includes("notify") || (told && now.getTime() - Date.parse(told) < HOUR)) return;
    run.data.told_faulty_at = iso(now);
    store.save(run);
    const of = run.data.manifest.name;
    this.#trouble(id, { what: "代码出错了", of, lines: ["日志里有详情"] }, `error:${id}`);
  }

  #well(id: string): void {
    const run = this.#the(id);
    if (!run.data.failures) return;
    run.data.failures = 0;
    this.#store.save(run);
  }

  // One call into the strategy: it sees a snapshot, and what it did is stored whole or not at all.

  #context(run: Run): object {
    const d = run.data;
    const m = declared(d.manifest);
    const opens = this.#store.get("opens_switch", run.id)?.state !== "paused";
    const now = iso(this.#store.now());
    if (!m.old)
      return {
        ...{ now, opens, state: { ...d.memory, ...d.params } },
        ...{ access: m.permissions.access, web: Object.keys(m.permissions.web) },
      };
    return {
      params: d.params,
      memory: d.memory,
      state: d.own,
      ...{ now, opens },
      transitions: m.old.states.transitions,
      orders: Object.fromEntries(
        this.#orders
          .live(run.id)
          .map((o) => [o.id, { state: o.state, kind: o.data.kind, order: o.data.order }]),
      ),
    };
  }

  /** Counts a try before it is made: what brings the process down is not tried for ever. A command
   * is run once at most, what comes at a time of day up to three times. How an order ended is told a
   * reducer until it took it, ever more seldom; one of the older form three times. */
  #tryFirst(id: string, next: Todo): boolean {
    const run = this.#the(id);
    const { todo } = run.data;
    const [first] = todo.splice(
      todo.findIndex((t) => JSON.stringify(t) === JSON.stringify(next)),
      1,
    ) as [Todo];
    todo.unshift(first);
    const lasts = first[0] === REDUCE && (first[1][0] as Action).type === ENDED;
    const command = Boolean(first[3]) || first[0] === "command" || first[0] === "hear";
    if (lasts) {
      const rest = Math.min(300, 2 ** first[2]);
      first[3] ??= null;
      first[4] = iso(plus(this.#store.now(), rest));
    } else if (first[2] >= (command ? 1 : 3)) {
      this.write(id, "error", `given up: ${first[0]} ${JSON.stringify(first[1]).slice(0, 200)}`);
      this.#dropFirst(id, "它执行到一半挂了");
      return false;
    }
    first[2] += 1;
    this.#store.save(run);
    return true;
  }

  /** It raised. How an order ended stays and is told again. */
  #failFirst(id: string, why: string): void {
    if (this.#the(id).data.todo[0]![4] === undefined) this.#dropFirst(id, why);
  }

  #dropFirst(id: string, why: string): void {
    const run = this.#the(id);
    this.#ended(run, false, `没有做成：${why}`);
    this.#store.save(run);
  }

  /** Crosses the first thing off. What came of a command is kept for who asked, across a restart
   * too, so that asking again never runs it again. */
  #ended(run: Run, ok: boolean, text: string): void {
    const request = run.data.todo.shift()?.[3];
    if (!request) return;
    const came = Object.entries({
      ...run.data.came_of,
      [request]: [ok, text] as [boolean, string],
    });
    run.data.came_of = Object.fromEntries(came.slice(-20));
    // Whoever waits looks once this is stored.
    queueMicrotask(() => this.#came.ring());
  }

  /** What a command came to, once it did or the owner has waited long enough. */
  async cameOf(id: string, request: string): Promise<[ok: boolean, text: string]> {
    const late = sleep(this.#config.pace.command, this.#tasks.signal).then(() => true);
    late.catch(() => {});
    for (;;) {
      const rung = this.#came.next.then(() => false);
      const found = this.#the(id).data.came_of?.[request];
      if (found) return found;
      if (await Promise.race([rung, late])) return [true, "它收到了，还没有做完。结果看它的页面"];
    }
  }

  /** Something for the strategy to do, kept until it has done it, across restarts too. */
  #give(id: string, method: string, args: unknown[], request?: string): void {
    const run = this.#get(id);
    // How an order ended is all that a reducer hears of it: it waits until the strategy is on again.
    const ended = method === REDUCE && (args[0] as Action).type === ENDED;
    if (run === null || (run.state === "off" && !ended)) return;
    const todo: Todo = [method, args, 0];
    if (request !== undefined) todo.push(request);
    run.data.todo.push(todo);
    this.#store.save(run);
    this.#live.get(id)?.wake.ring();
  }

  /** `first`: this is the first thing of the strategy's list, crossed off with the answer. */
  async #call(
    id: string,
    live: Live,
    method: string,
    args: unknown[],
    first = false,
  ): Promise<void> {
    const run = this.#the(id);
    const { keys } = run.data;
    const manifest = declared(run.data.manifest);
    const { venue: at, access, web } = manifest.permissions;
    // The owner may change one while it works: it is held to what it was given.
    const given = { ...run.data.params };
    let prepared: OrderData | null = null;

    const okx = async (path: unknown, query: unknown): Promise<unknown> => {
      if (typeof path !== "string" || !object(query))
        throw new Refused("a read takes a path and an object of its query");
      if (at === null) throw new Refused("它没有声明要读交易所");
      const venue = this.#venues[at];
      const own = venue.isPrivate(path);
      // The platform's own key for it to look orders up with is not the strategy's to use.
      if (own && !reads(manifest))
        throw new Refused(
          manifest.old
            ? `它没有声明要看账户（manifest 的 keys 里没有 read），不能读 ${path}`
            : `它没有声明要看账户（permissions.okx.access 里没有 account），不能读 ${path}`,
        );
      if (!own && !access.includes("market"))
        throw new Refused(
          `它没有声明要读行情（permissions.okx.access 里没有 market），不能读 ${path}`,
        );
      return venue.fetchQuery({ path, query }, own ? await this.#keys.readKey(keys.read) : null);
    };
    const site = (name: unknown, query: unknown): Promise<unknown> => {
      if (typeof name !== "string" || !object(query))
        throw new Refused("a read takes an address and an object of its query");
      return this.#web.read(name, Object.hasOwn(web, name) ? web[name] : undefined, query);
    };
    const answers = async (what: string, given: unknown[]): Promise<unknown> => {
      try {
        if (what === "read" || what === "okx" || what === "web") {
          this.#counted(id);
          if (what === "read" && manifest.old)
            return await (at === null ? site : okx)(given[0], given[1]);
          if (what === "web") return await site(given[0], given[1]);
          const answer = await okx(given[0], given[1]);
          return this.#venues[at!].trading.parseRead(answer);
        }
        if (what === "history") {
          const [field, since] = given;
          if (typeof field !== "string" || !manifest.state[field]?.history)
            throw new Refused(`manifest 的 state 没有写要记 ${String(field)} 的历史`);
          return this.#store.points(id, field, String(since), MOST_POINTS);
        }
        if (what === "propose") {
          if (prepared !== null) throw new Refused("one live order at a time");
          const [kind, order, why, minutes] = given;
          prepared = await this.#orders.prepare(id, kind, order, String(why), Number(minutes));
          return prepared.id;
        }
      } catch (e) {
        if (e instanceof NoAnswer) throw new Refused(e.message);
        throw e;
      }
      throw new Refused(`no such thing to ask: ${what}`);
    };

    const said = await unless(
      live.end.signal,
      live.box!.call(method, args, {
        context: this.#context(run),
        answers,
        seconds: this.#config.pace.call,
      }),
    );
    try {
      this.store(id, said, prepared, first, given);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      this.write(id, "error", `what ${method} did was not stored: ${e.message}`);
      this.#faulty(id);
      if (first) this.#failFirst(id, FAULTY);
    }
  }

  #counted(id: string): void {
    const now = performance.now();
    const last = (this.#read.get(id) ?? []).filter((t) => t > now - 60_000);
    if (last.length >= MOST_READS) throw new Refused(`一分钟里最多读 ${MOST_READS} 次`);
    last.push(now);
    this.#read.set(id, last);
  }

  /** Stores all of what one call did. Raises Refused and stores none of it when any part is not to
   * be. */
  store(
    id: string,
    said: Said,
    prepared: OrderData | null,
    first: boolean,
    given: Run["data"]["params"],
  ): void {
    const store = this.#store;
    const run = this.#the(id);
    const d = run.data;
    if (!object(said.memory) || bytes(said.memory) > MOST_BYTES)
      throw new Refused(`the state is an object of at most ${MOST_BYTES} bytes`);
    if (!Array.isArray(said.did) || !said.did.every(Array.isArray))
      throw new Refused("what it did is no list");
    const m = declared(d.manifest);
    const memory = m.old ? said.memory : this.#mine(m, said.memory, given);
    const withdrawn: Withdrawn[] = [];
    store.tx(() => {
      d.memory = memory;
      d.worked_at = iso(store.now());
      if (first) {
        const made = prepared?.id;
        this.#ended(run, true, made ? `已提出 #${made}，还要你签名` : "");
      }
      for (const did of said.did.slice(0, MOST_DID)) this.#do(run, did, prepared, withdrawn);
      if (!m.old) this.#keep(run, m);
      if (bytes(d.report) > MOST_BYTES)
        throw new Refused(`a report is at most ${MOST_BYTES} bytes`);
      store.save(run);
      const health = store.get("strategy_health", id);
      if (health?.state === "failing") store.move(health, "WORKED");
      if (d.began !== null && d.has !== null) {
        const version = store.the("package_version", d.version);
        const result = Number((d.has - d.began).toFixed(8));
        if (version.data.result !== result) {
          version.data.result = result;
          store.save(version);
          this.#versions.report(version);
        }
      }
      this.report(run);
    });
    // Only now: how each ended is one more thing for the strategy to do.
    for (const { why, ...which } of withdrawn)
      this.#orders.withdraw({ strategy: id, ...which }, why);
  }

  /** What is left of a reducer's state without what only the owner changes. */
  #mine(
    m: Manifest,
    state: Record<string, unknown>,
    given: Run["data"]["params"],
  ): Record<string, unknown> {
    const rest = { ...state };
    for (const [name, { label }] of Object.entries(paramsOf(m))) {
      if (rest[name] !== given[name]) throw new Refused(`“${label}”只有管理员能改，这次做的都不算`);
      delete rest[name];
    }
    return rest;
  }

  /** Notes every figure whose history is kept, when it changed. Null means that it is not known now. */
  #keep(run: Run, m: Manifest): void {
    const d = run.data;
    for (const [name, { history }] of Object.entries(m.state)) {
      const value = d.memory[name];
      if (!history || typeof value !== "number") continue;
      if (this.#store.addPoint(run.id, name, value)) this.#figure(run, name, value);
      else if (name === d.funds?.metric) d.has = value;
    }
  }
  #figure(run: Run, name: string, value: number): void {
    const d = run.data;
    if (name === d.funds?.metric) {
      d.has = value;
      d.began ??= value;
    }
    const at = iso(this.#store.now());
    this.#store.report("metric", { strategy: run.id, name, at, value });
  }

  /** One thing a strategy did. */
  #do(run: Run, did: unknown[], prepared: OrderData | null, withdrawn: Withdrawn[]): void {
    const d = run.data;
    const [what, a, b] = did;
    if (what === "move" && typeof a === "string") this.#own(run, a);
    else if (what === "report" && object(a)) Object.assign(d.report, a);
    else if (what === "metric" && typeof a === "string" && typeof b === "number") {
      if (!d.metrics.includes(a)) throw new Refused(`ui.json shows no metric ${a}`);
      this.#figure(run, a, b);
    } else if (what === "notify" && typeof a === "string") {
      const more = typeof b === "string" ? b : "";
      // One that says it all in one text, as versions before could only, has no first line.
      const [first, rest] = more || a.length <= FIRST_LINE ? [a, more] : ["有消息", a];
      this.#notices.say("alert", {
        ...{ tone: "says", what: first.slice(0, FIRST_LINE), of: d.manifest.name, lines: [] },
        quote: { from: "策略说的，平台没有核对", text: rest.slice(0, 500) },
        open: { label: "看策略", path: `/strategies/${run.id}` },
      });
    } else if (what === "log" && typeof a === "string") this.write(run.id, "info", a);
    else if (what === "propose" && prepared !== null && a === prepared.id)
      this.#orders.commit(prepared);
    else if (what === "pause" && typeof a === "string") this.#pauses(run, a, withdrawn);
    else if (what === "withdraw" && typeof a === "string")
      withdrawn.push({ id: a, why: "策略收回了它" });
    else throw new Refused(`nothing the platform knows: ${JSON.stringify(did).slice(0, 100)}`);
  }

  /** It may stop itself from opening; only the owner lets it go on. */
  #pauses(run: Run, reason: string, withdrawn: Withdrawn[]): void {
    const store = this.#store;
    if (store.move(store.the("opens_switch", run.id), "PAUSE") === null) return;
    this.#notices.say("strategy", {
      ...{ tone: "bad", what: "自己暂停了开仓", of: run.data.manifest.name },
      lines: ["要继续，请在它的页面恢复开仓"],
      quote: { from: "策略说的，平台没有核对", text: reason.slice(0, 500) },
      open: { label: "看策略", path: `/strategies/${run.id}` },
    });
    withdrawn.push({ kind: "open", why: "策略暂停了开仓" });
  }

  #own(run: Run, event: string): void {
    const d = run.data;
    const { transitions, labels } = declared(d.manifest).old!.states;
    const t = transitions.find((x) => x.on === event && x.from.includes(d.own));
    if (t === undefined) throw new Refused(`${event} from ${d.own} is not declared`);
    this.#store.record("strategy_own", run.id, event, d.own, t.to);
    d.own = t.to;
    d.own_label = labels[t.to]!;
    this.#store.save(run);
    // Whether another version could take over depends on this state.
    this.#versions.reportAll(run.id);
  }

  write(id: string, level: "info" | "warning" | "error", text: string): void {
    const version = this.#get(id)?.data.version ?? "";
    const at = iso(this.#store.now());
    this.#store.report("log", { strategy: id, version, at, level, text: text.slice(0, 4000) });
  }

  // What comes from outside.

  orderEnded(id: string, order: EndedOrder): void {
    const run = this.#get(id);
    if (run === null) return;
    const { state: result, ...rest } = order;
    if (declared(run.data.manifest).old) this.#give(id, "order", [order]);
    else this.#give(id, ...asAction(ENDED, { order: { ...rest, result } }));
  }

  /** A command the owner signed: whether it was done, and what there is to say of it. */
  async command(
    request: string,
    id: string,
    name: string,
    value: Extract<OwnerRequest, { kind: "command" }>["value"],
  ): Promise<[ok: boolean, text: string]> {
    const run = this.#get(id);
    const m = run && declared(run.data.manifest);
    const buttons = m ? buttonsOf(m) : {};
    if (run !== null && m !== null && Object.hasOwn(buttons, name)) {
      const asked =
        Object.hasOwn(run.data.came_of ?? {}, request) ||
        run.data.todo.some((t) => t[3] === request);
      if (!asked) {
        if (run.state !== "running") return [false, "它现在没有运行，不能执行"];
        // The older form took one value and declared none.
        if (m.old) {
          this.#give(id, "command", [name, value], request);
          return this.cameOf(id, request);
        }
        const input = value ?? {};
        if (typeof input !== "object") return [false, "这个按钮的内容要写明名字"];
        const wants = buttons[name]!.input;
        for (const word of new Set([...Object.keys(wants), ...Object.keys(input)])) {
          if (!Object.hasOwn(wants, word)) return [false, `这个按钮不要 ${word}`];
          if (!Object.hasOwn(input, word)) return [false, `没有说“${wants[word]!.label}”是多少`];
          if (!inRange(wants[word]!, input[word]))
            return [false, `“${wants[word]!.label}”的这个值不在允许的范围里`];
        }
        this.#give(id, ...asAction(name, input), request);
      }
      return this.cameOf(id, request);
    }
    const why = this.#platformCommand(id, name);
    return [!why, why];
  }

  #platformCommand(id: string, name: string): string {
    const store = this.#store;
    const run = this.#get(id);
    if (run === null) return "引擎没有这个策略";
    if (name === "pause_open" || name === "resume_open") {
      const moved = store.tx(() => {
        const event = name === "pause_open" ? "PAUSE" : "RESUME";
        const found = store.move(store.the("opens_switch", id), event);
        this.report(run);
        return found;
      });
      if (name === "pause_open")
        this.#orders.withdraw({ strategy: id, kind: "open" }, "你暂停了开仓");
      return moved === null ? "已经是这样了" : "";
    }
    if (name === "take_off") return this.#takeOff(id);
    if (name === "start") return this.#start(id);
    return "这个策略没有这个指令";
  }

  /** All of them or none: they were signed as one. */
  setParams(id: string, given: Record<string, string | number>): string {
    const run = this.#get(id);
    if (run === null) return "引擎没有这个策略";
    const m = declared(run.data.manifest);
    const params = paramsOf(m);
    for (const [name, value] of Object.entries(given)) {
      if (!Object.hasOwn(params, name)) return `这个策略没有参数 ${name}`;
      if (!inRange(params[name]!, value)) return `“${params[name]!.label}”的这个值不在允许的范围里`;
    }
    this.#store.tx(() => {
      Object.assign(run.data.params, given);
      this.#store.save(run);
      this.report(run);
    });
    const labels = Object.keys(given).map((name) => `“${params[name]!.label}”`);
    this.#orders.withdraw({ strategy: id }, `你改了参数${labels.join("、")}`);
    if (!m.old) this.#give(id, ...asAction("set", { changed: Object.keys(given) }));
    return "";
  }

  setKeys(id: string, chosen: Chosen): string {
    const found = this.#get(id);
    if (found === null) return "引擎没有这个策略";
    const why = this.#keys.problem(declared(found.data.manifest), chosen);
    if (why) return why;
    // What was proposed is to be signed with the key before.
    this.#orders.withdraw({ strategy: id }, "你换了密钥");
    this.#store.tx(() => {
      const run = this.#the(id);
      run.data.keys = { trade: chosen.trade, read: chosen.read };
      this.#store.save(run);
      this.report(run);
    });
    return "";
  }

  /** The names of the strategies that run on this key. */
  withKey(id: string): string[] {
    return this.#store
      .all("strategy_run")
      .filter((r) => r.state !== "off")
      .filter((r) => r.data.keys.trade === id || r.data.keys.read === id)
      .map((r) => r.data.manifest.name);
  }

  /** What an agent said to the strategy. Returns why it is not heard, or an empty text. */
  tell(id: string, sender: string, action: string, message: Record<string, unknown>): string {
    const run = this.#get(id);
    if (run === null || run.state !== "running") return "this strategy is not running";
    const m = declared(run.data.manifest);
    if (m.old && m.old.kind !== "agent") return "only a strategy of kind agent hears an agent";
    if (!m.old && !heard(m).includes(action)) {
      const may = heard(m).join(", ");
      return may
        ? `it hears an agent only by these actions: ${may}`
        : "this strategy hears no agent";
    }
    if (run.data.todo.length >= 20) return "it has not caught up with what it was told before";
    if (m.old) this.#give(id, "hear", [sender, message]);
    else this.#give(id, ...asAction(action, { from: sender, message }));
    return "";
  }

  /** The process a strategy runs in now. */
  box(id: string): Box | null {
    return this.#live.get(id)?.box ?? null;
  }

  async stop(): Promise<void> {
    for (const live of this.#live.values()) live.end.abort();
    await this.#tasks.stop();
    await Promise.all([...this.#live.values()].map(async (live) => live.box?.stop()));
  }
}
