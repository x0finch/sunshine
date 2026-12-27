// Strategies running, each in a process of its own that can fall without the others.
import {
  buttonsOf,
  heard,
  inRange,
  keyedBy,
  kindOf,
  type Manifest,
  paramsOf,
  trades,
  writtenIn,
} from "@sunshine/shared/package";
import { methodsOf } from "@sunshine/shared/capabilities";
import type { Message } from "@sunshine/shared/records";
import type { Keys as Chosen, OwnerRequest } from "@sunshine/shared/requests";
import { Box, type Said } from "./box.ts";
import { use, type Capabilities, type Tools } from "./capabilities.ts";
import { nextTime, timersOf, firstTimes } from "./clock.ts";
import type { Config } from "./config.ts";
import type { Keys } from "./keys.ts";
import type { Notices } from "./notify.ts";
import { NO_KEY, type Orders } from "./orders.ts";
import type { Store } from "./store.ts";
import type { Action, Thing, Todo } from "./things.ts";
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
const START = "start";
const ENDED = "order_ended";
/** What is sent again until the strategy took it: its orders hang on it. */
const INSISTS = [START, ENDED];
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
  readonly #capabilities: Capabilities;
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
    capabilities: Capabilities,
  ) {
    this.#store = store;
    this.#config = config;
    this.#versions = versions;
    this.#orders = orders;
    this.#notices = notices;
    this.#keys = keys;
    this.#capabilities = capabilities;
  }

  #get(id: string): Run | null {
    return this.#store.get("strategy_run", id);
  }
  #the(id: string): Run {
    return this.#store.the("strategy_run", id);
  }

  report(run: Run): void {
    const d = run.data;
    const m = d.manifest;
    const { name } = m;
    const { version, params, keys } = d;
    this.#store.report("strategy", {
      id: run.id,
      state: run.state,
      opens: this.#store.get("opens_switch", run.id)?.state ?? "open",
      health: this.#store.get("strategy_health", run.id)?.state ?? "well",
      updated_at: d.worked_at ?? "",
      ...{ name, kind: kindOf(m), trades: trades(m) },
      ...{ version, params, report: d.memory, keys },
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

  #move(id: string, event: string, facts: Record<string, boolean> = {}): string[] {
    const run = this.#the(id);
    const effects = this.#store.tx(() => {
      const found = this.#store.move(run, event, facts) ?? [];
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
      if (!writtenIn(run.data.manifest).readable) this.#unreadable(run);
      // Still a draft: the version became current just before the engine went down.
      else
        this.#act(
          run.id,
          this.#move(run.id, run.state === "draft" ? "VERSION_CURRENT" : "RESTARTED"),
        );
  }

  #tools(id: string): Omit<Tools, "order"> {
    return {
      openKey: async () => {
        const key = await this.#keys.readKey(this.#the(id).data.keys.read);
        if (key === null) throw new Refused(NO_KEY);
        return key;
      },
      tell: (action) => this.#tell(id, action),
    };
  }

  /** Its version was written for an engine that ran them otherwise. Nothing of it can go on, so it
   * is taken off and the owner told, who has to look after what it holds. */
  #unreadable(run: Run): void {
    const { id, data: d } = run;
    const { manifest } = writtenIn(d.manifest);
    Object.assign(d, { manifest, memory: {}, params: {}, todo: [], funds: null, has: null });
    Object.assign(d, { began: null, failures: 0 });
    delete d.timers;
    this.#store.tx(() => {
      this.#store.save(run);
      this.#store.dropPoints(id);
    });
    if (this.#move(id, "TAKEN_OFF").length) {
      this.#orders.withdraw({ strategy: id }, "策略下线了");
      const what = "下线了，引擎不再支持它的写法";
      const lines = ["它的持仓现在没有策略盯着", "要继续，请换上新写法的版本"];
      this.#trouble(id, { what, of: manifest.name, lines });
    }
    // No process of it was started since the engine is up, so there is none to wind down.
    this.#move(id, "RESTARTED");
    this.report(this.#the(id));
    this.#versions.reportAll(id);
  }

  #takeOff(id: string): string {
    const { state } = this.#the(id);
    if (["finishing", "stopping"].includes(state)) return "它正在下线";
    if (state === "off") return "它已经下线了";
    this.#act(id, this.#move(id, "TAKEN_OFF", { order_open: this.#hasOrder(id) }));
    return "";
  }

  /** Whether one of its orders may still come to something, once what is not signed is withdrawn. */
  #hasOrder(id: string): boolean {
    this.#orders.withdraw({ strategy: id }, "策略下线了");
    return this.#orders.live(id).length > 0;
  }

  /** Whether one that was taken off has nothing left to hear. What it was told and could not take in
   * waits until it is on again. */
  #finished(id: string): boolean {
    if (this.#the(id).state !== "finishing" || this.#hasOrder(id)) return false;
    return !this.#the(id).data.todo.some(([a, tries]) => INSISTS.includes(a.type) && !tries);
  }

  #start(id: string): string {
    const run = this.#the(id);
    if (["finishing", "stopping"].includes(run.state)) return "它正在下线，等它停下再启动";
    if (run.state !== "off") return "它已经在运行";
    const fault = this.#versions.fault(this.#store.the("package_version", run.data.version));
    const why = fault || this.#keys.problem(run.data.manifest, run.data.keys);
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
    // It was there to hear of its order, which has ended: that waits until it is on again.
    const over = this.#the(id).state === "finishing" && !this.#hasOrder(id);
    this.#act(id, this.#move(id, over ? "ORDERS_ENDED" : "BACKOFF_ENDED"));
  }

  /** The first it is sent in every process, whatever waits. */
  #greet(id: string): void {
    const run = this.#the(id);
    const rest = run.data.todo.filter(([action]) => action.type !== START);
    run.data.todo = [[{ type: START }, 0], ...rest];
    this.#store.save(run);
  }

  /** One process from its start to its end. */
  async #life(id: string, live: Live): Promise<void> {
    const signal = live.end.signal;
    let event = "EXITED";
    try {
      const { version, manifest } = this.#the(id).data;
      const m = manifest;
      const timers = timersOf(m);
      const starting = Box.start(this.#versions.files(version), this.#config);
      // Told to end while it starts, it is still to be stopped once it is there.
      starting.then(
        (box) => (signal.aborted || this.#tasks.signal.aborted ? box.stop() : undefined),
        () => {},
      );
      live.box = await unless(signal, starting);
      this.#move(id, "HEARTBEAT");
      this.#wind(id, m);
      this.#greet(id);
      const seconds = (): number => performance.now() / 1000;
      const began = seconds();
      for (;;) {
        if (this.#finished(id)) {
          event = "ORDERS_ENDED";
          break;
        }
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
          if (!todo) await this.#call(id, live, { type: next });
          else if (this.#tryFirst(id, next)) await this.#call(id, live, next[0], true);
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

  /** Sets its timers when it was just put on. */
  #wind(id: string, m: Manifest): void {
    const run = this.#the(id);
    if (run.data.timers !== undefined) return;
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
    if (run.state === "finishing") {
      const hears = todo.filter(([action]) => INSISTS.includes(action.type));
      // Not more than a second: that an order is to be signed again is told nobody.
      return (
        hears.find((t) => t[3] === undefined || left(t[3]) <= 0) ??
        Math.min(1, ...hears.map((t) => left(t[3]!)))
      );
    }
    let changed = false;
    for (const [name, t] of Object.entries(timers))
      if ("at" in t && left(times[name]!) <= 0) {
        times[name] = nextTime(t, new Date(times[name]!), now);
        todo.push([{ type: name }, 0]);
        changed = true;
      }
    if (changed) store.save(run);
    const ready = todo.find((t) => t[3] === undefined || left(t[3]) <= 0);
    if (ready) return ready;
    const [soonest] = Object.keys(timers).sort((a, b) => left(times[a]!) - left(times[b]!));
    if (soonest === undefined || left(times[soonest]!) > 0)
      return Math.min(
        LONGEST_SLEEP,
        ...todo.map((t) => left(t[3]!)),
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
      // Often it is the exchange that takes the key no more, which is said as what it is.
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
    const m = d.manifest;
    const opens =
      run.state !== "finishing" && this.#store.get("opens_switch", run.id)?.state !== "paused";
    const now = iso(this.#store.now());
    return {
      ...{ now, opens, state: { ...d.memory, ...d.params } },
      methods: methodsOf(m.permissions).map((x) => x.path),
      trades: trades(m) ? keyedBy(m) : null,
    };
  }

  /** Counts a try before it is made: what brings the process down is not tried for ever. A command
   * is run once at most, what comes at a time of day up to three times. That it started and how an
   * order ended is told until it was taken in, ever more seldom. */
  #tryFirst(id: string, next: Todo): boolean {
    const run = this.#the(id);
    const { todo } = run.data;
    const m = run.data.manifest;
    const [first] = todo.splice(
      todo.findIndex((t) => JSON.stringify(t) === JSON.stringify(next)),
      1,
    ) as [Todo];
    todo.unshift(first);
    if (INSISTS.includes(first[0].type)) {
      const rest = Math.min(300, 2 ** first[1]);
      first[2] ??= null;
      first[3] = iso(plus(this.#store.now(), rest));
    } else if (first[1] >= (first[2] || heard(m).includes(first[0].type) ? 1 : 3)) {
      this.write(id, "error", `given up: ${JSON.stringify(first[0]).slice(0, 200)}`);
      this.#dropFirst(id, "它执行到一半挂了");
      return false;
    }
    first[1] += 1;
    this.#store.save(run);
    return true;
  }

  /** It raised. What it is to take in stays and is told again. */
  #failFirst(id: string, why: string): void {
    if (this.#the(id).data.todo[0]![3] === undefined) this.#dropFirst(id, why);
  }

  #dropFirst(id: string, why: string): void {
    const run = this.#the(id);
    this.#ended(run, false, `没有做成：${why}`);
    this.#store.save(run);
  }

  /** Crosses the first thing off. What came of a command is kept for who asked, across a restart
   * too, so that asking again never runs it again. */
  #ended(run: Run, ok: boolean, text: string): void {
    const request = run.data.todo.shift()?.[2];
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
  #give(id: string, action: Action, request?: string): void {
    const run = this.#get(id);
    // How an order ended is all that one hears that was taken off.
    if (run === null) return;
    if (["finishing", "off"].includes(run.state) && action.type !== ENDED) return;
    const todo: Todo = [action, 0];
    if (request !== undefined) todo.push(request);
    run.data.todo.push(todo);
    this.#store.save(run);
    this.#live.get(id)?.wake.ring();
  }

  /** `first`: this is the first thing of the strategy's list, crossed off with the answer. */
  async #call(id: string, live: Live, action: Action, first = false): Promise<void> {
    const run = this.#the(id);
    const { manifest } = run.data;
    // The owner may change one while it works: it is held to what it was given.
    const given = { ...run.data.params };
    const order = this.#orders.call(id);
    const tools = { ...this.#tools(id), order };

    const answers = async (what: string, given: unknown[]): Promise<unknown> => {
      try {
        if (what === "use") {
          this.#counted(id);
          return await use(this.#capabilities, manifest.permissions, given[0], given[1], tools);
        }
        if (what === "history") {
          const [field, since] = given;
          if (typeof field !== "string" || !manifest.state[field]?.history)
            throw new Refused(`manifest 的 state 没有写要记 ${String(field)} 的历史`);
          return this.#store.points(id, field, String(since), MOST_POINTS);
        }
      } catch (e) {
        if (e instanceof NoAnswer) throw new Refused(e.message);
        throw e;
      }
      throw new Refused(`no such thing to ask: ${what}`);
    };

    const said = await unless(
      live.end.signal,
      live.box!.call("reduce", [action], {
        context: this.#context(run),
        answers,
        seconds: this.#config.pace.call,
      }),
    );
    try {
      this.store(id, said, order, first, given);
      order.follow();
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      this.write(id, "error", `what ${action.type} did was not stored: ${e.message}`);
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
    order: ReturnType<Orders["call"]>,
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
    const m = d.manifest;
    const memory = this.#mine(m, said.memory, given);
    const withdrawn: Withdrawn[] = [];
    store.tx(() => {
      d.memory = memory;
      d.worked_at = iso(store.now());
      if (first) {
        const made = order.made();
        this.#ended(run, true, made ? `已提出 #${made}，还要你签名` : "");
      }
      order.store();
      for (const did of said.did.slice(0, MOST_DID)) this.#do(run, did, withdrawn);
      this.#keep(run, m);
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

  /** What is left of its state without what only the owner changes. */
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
  #do(run: Run, did: unknown[], withdrawn: Withdrawn[]): void {
    const d = run.data;
    const [what, a, b] = did;
    if (what === "notify" && typeof a === "string") {
      const more = typeof b === "string" ? b : "";
      // One that says it all in one long text has no first line.
      const [first, rest] = more || a.length <= FIRST_LINE ? [a, more] : ["有消息", a];
      this.#notices.say("alert", {
        ...{ tone: "says", what: first.slice(0, FIRST_LINE), of: d.manifest.name, lines: [] },
        quote: { from: "策略说的，平台没有核对", text: rest.slice(0, 500) },
        open: { label: "看策略", path: `/strategies/${run.id}` },
      });
    } else if (what === "log" && typeof a === "string") this.write(run.id, "info", a);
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

  write(id: string, level: "info" | "warning" | "error", text: string): void {
    const version = this.#get(id)?.data.version ?? "";
    const at = iso(this.#store.now());
    this.#store.report("log", { strategy: id, version, at, level, text: text.slice(0, 4000) });
  }

  // What comes from outside.

  /** What a capability has for a strategy. How an order ended it may say twice, once as it ended and
   * once more when the strategy starts anew and asks. */
  #tell(id: string, action: Action): void {
    const run = this.#get(id);
    if (run === null || !this.#versions.readable(run.data.version)) return;
    const same = JSON.stringify(action);
    if (run.data.todo.some(([waits]) => JSON.stringify(waits) === same)) return;
    this.#give(id, action);
  }

  /** A command the owner signed: whether it was done, and what there is to say of it. */
  async command(
    request: string,
    id: string,
    name: string,
    value: Extract<OwnerRequest, { kind: "command" }>["value"],
  ): Promise<[ok: boolean, text: string]> {
    const run = this.#get(id);
    const m = run && run.data.manifest;
    const buttons = m ? buttonsOf(m) : {};
    if (run !== null && m !== null && Object.hasOwn(buttons, name)) {
      const asked =
        Object.hasOwn(run.data.came_of ?? {}, request) ||
        run.data.todo.some((t) => t[2] === request);
      if (!asked) {
        if (run.state !== "running") return [false, "它现在没有运行，不能执行"];
        const input = value ?? {};
        const wants = buttons[name]!.input;
        for (const word of new Set([...Object.keys(wants), ...Object.keys(input)])) {
          if (!Object.hasOwn(wants, word)) return [false, `这个按钮不要 ${word}`];
          if (!Object.hasOwn(input, word)) return [false, `没有说“${wants[word]!.label}”是多少`];
          if (!inRange(wants[word]!, input[word]))
            return [false, `“${wants[word]!.label}”的这个值不在允许的范围里`];
        }
        this.#give(id, { ...input, type: name }, request);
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
    const m = run.data.manifest;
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
    this.#give(id, { type: "set", changed: Object.keys(given) });
    return "";
  }

  setKeys(id: string, chosen: Chosen): string {
    const found = this.#get(id);
    if (found === null) return "引擎没有这个策略";
    const why = this.#keys.problem(found.data.manifest, chosen);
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
    const m = run.data.manifest;
    if (!heard(m).includes(action)) {
      const may = heard(m).join(", ");
      return may
        ? `it hears an agent only by these actions: ${may}`
        : "this strategy hears no agent";
    }
    if (run.data.todo.length >= 20) return "it has not caught up with what it was told before";
    this.#give(id, { type: action, from: sender, message });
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
