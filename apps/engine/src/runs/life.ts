// The life of a strategy's process: started, replaced, started again after a fall, wound down. Each
// of these stores the state first and then does what it asks for.
import { writtenIn } from "@sunshine/strategy/package";
import type { Box, StartBox } from "../box/box.ts";
import {
  Bell,
  Failed,
  Gone,
  iso,
  logger,
  messageOf,
  nameOf,
  Refused,
  sleep,
  Stopped,
  unless,
} from "../util.ts";
import { FAULTY, type Calls } from "./call.ts";
import type { Health } from "./health.ts";
import type { Held, Live, Run } from "./held.ts";
import { cutRecord, whyOf } from "./record.ts";
import { INSISTS, type Todos } from "./todos.ts";

const log = logger("engine.runs");

export class Life {
  readonly #held: Held;
  readonly #todos: Todos;
  readonly #health: Health;
  readonly #calls: Calls;
  readonly #startBox: StartBox;

  constructor(...[held, todos, health, calls, start]: [Held, Todos, Health, Calls, StartBox]) {
    this.#held = held;
    this.#todos = todos;
    this.#health = health;
    this.#calls = calls;
    this.#startBox = start;
  }

  /** A version became current: run it, whatever ran before. */
  switched(id: string): void {
    this.#held.came.ring();
    this.#act(id, this.#held.move(id, "VERSION_CURRENT"));
  }

  restarted(): void {
    const held = this.#held;
    for (const run of held.store.all("strategyRun")) {
      if (!writtenIn(run.data.manifest).readable) {
        this.#unreadable(run);
        continue;
      }
      this.#cut(run);
      // What stands in its way may be another thing for the engine that starts now.
      held.report(run);
      // Still a draft: the version became current just before the engine went down.
      this.#act(run.id, held.move(run.id, run.state === "draft" ? "VERSION_CURRENT" : "RESTARTED"));
    }
  }

  /** The calls it was in when the engine before it stopped: each was counted as begun before it was
   * made, and never ended. Only why it came is known of it. */
  #cut(run: Run): void {
    const d = run.data;
    const m = d.manifest;
    const store = this.#held.store;
    console.log("CUT", run.id, JSON.stringify(d.timetable), JSON.stringify(d.todo));
    for (const [name, entry] of Object.entries(d.timetable ?? {})) {
      if (entry.tries === 0) continue;
      const [title, why] = whyOf(m, { type: name }, true);
      store.report("run", cutRecord(run.id, d.version, title, why, entry.next));
    }
    const [first] = d.todo;
    if (first === undefined || first[1] === 0 || INSISTS.includes(first[0].type)) return;
    const [title, why] = whyOf(m, first[0], false);
    store.report("run", cutRecord(run.id, d.version, title, why, iso(store.now())));
  }

  /** Its version was written for an engine that ran them otherwise. Nothing of it can go on, so it
   * is taken off and the owner told, who has to look after what it holds. */
  #unreadable(run: Run): void {
    const held = this.#held;
    const { id, data: d } = run;
    const { manifest } = writtenIn(d.manifest);
    Object.assign(d, { manifest, memory: {}, params: {}, todo: [], funds: null, has: null });
    Object.assign(d, { began: null, failures: 0 });
    delete d.timetable;
    delete d.timers;
    held.store.tx(() => {
      held.store.save(run);
      held.store.dropPoints(id);
    });
    if (held.move(id, "TAKEN_OFF").length) {
      held.orders.withdraw({ strategy: id }, "策略下线了");
      const what = "下线了，引擎不再支持它的写法";
      const lines = ["它的持仓现在没有策略盯着", "要继续，请换上新写法的版本"];
      held.trouble(id, { what, of: manifest.name, lines });
    }
    // No process of it was started since the engine is up, so there is none to wind down.
    held.move(id, "RESTARTED");
    held.report(held.the(id));
    held.versions.reportAll(id);
  }

  takeOff(id: string): string {
    const { state } = this.#held.the(id);
    if (["finishing", "stopping"].includes(state)) return "它正在下线";
    if (state === "off") return "它已经下线了";
    this.#act(id, this.#held.move(id, "TAKEN_OFF", { orderOpen: this.#hasOrder(id) }));
    // Nothing comes by the clock any more; put on again it starts from its manifest.
    const run = this.#held.the(id);
    delete run.data.timetable;
    this.#held.store.save(run);
    return "";
  }

  /** Whether one of its orders may still come to something, once what is not signed is withdrawn. */
  #hasOrder(id: string): boolean {
    this.#held.orders.withdraw({ strategy: id }, "策略下线了");
    return this.#held.orders.live(id).length > 0;
  }

  /** Whether one that was taken off has nothing left to hear. What it was told and could not take in
   * waits until it is on again. */
  #finished(id: string): boolean {
    if (this.#held.the(id).state !== "finishing" || this.#hasOrder(id)) return false;
    return !this.#todos.insists(id);
  }

  start(id: string): string {
    const held = this.#held;
    const run = held.the(id);
    if (["finishing", "stopping"].includes(run.state)) return "它正在下线，等它停下再启动";
    if (run.state !== "off") return "它已经在运行";
    const fault = held.versions.fault(held.store.the("packageVersion", run.data.version));
    const why = fault || held.keys.problem(run.data.manifest, run.data.keys);
    if (why) return why;
    delete run.data.timetable;
    delete run.data.timers;
    held.store.save(run);
    this.#act(id, held.move(id, "VERSION_CURRENT"));
    return "";
  }

  #act(id: string, effects: string[]): void {
    if (effects.includes("startProcess") || effects.includes("replaceProcess"))
      this.#replace(id, (live) => this.#life(id, live));
    else if (effects.includes("windDown"))
      this.#replace(id, async () => void this.#held.move(id, "EXITED"));
    else if (effects.includes("startBackoff")) this.#replace(id, (live) => this.#backOff(id, live));
  }

  /** Ends what the strategy is at and does `work` instead. */
  #replace(id: string, work: (live: Live) => Promise<void>): void {
    const { live: all, tasks } = this.#held;
    const old = all.get(id);
    old?.end.abort();
    const live: Live = {
      task: Promise.resolve(),
      end: new AbortController(),
      box: old?.box ?? null,
      wake: new Bell(),
    };
    all.set(id, live);
    live.task = tasks.run(
      id,
      async () => {
        await old?.task;
        await live.box?.stop();
        live.box = null;
        await work(live);
      },
      AbortSignal.any([live.end.signal, tasks.signal]),
    );
  }

  async #backOff(id: string, live: Live): Promise<void> {
    const wait = this.#health.fell(id);
    await sleep(wait, live.end.signal);
    // It was there to hear of its order, which has ended: that waits until it is on again.
    const over = this.#held.the(id).state === "finishing" && !this.#hasOrder(id);
    this.#act(id, this.#held.move(id, over ? "ORDERS_ENDED" : "BACKOFF_ENDED"));
  }

  /** One process from its start to its end. */
  async #life(id: string, live: Live): Promise<void> {
    const held = this.#held;
    const todos = this.#todos;
    const signal = live.end.signal;
    let event = "EXITED";
    try {
      const { version, manifest } = held.the(id).data;
      const m = manifest;
      const starting = this.#startBox(held.versions.files(version));
      // Told to end while it starts, it is still to be stopped once it is there.
      starting.then(
        (box) => (signal.aborted || held.tasks.signal.aborted ? box.stop() : undefined),
        () => {},
      );
      live.box = await unless(signal, starting);
      held.move(id, "HEARTBEAT");
      todos.wind(id, m);
      todos.greet(id);
      const seconds = (): number => performance.now() / 1000;
      const began = seconds();
      for (;;) {
        if (this.#finished(id)) {
          event = "ORDERS_ENDED";
          break;
        }
        const rung = live.wake.next;
        const next = todos.next(id);
        if (typeof next === "number") {
          const clock = new AbortController();
          const tick = sleep(Math.min(next, held.config.pace.sleep), clock.signal).catch(() => {});
          await unless(signal, Promise.race([rung, tick]));
          clock.abort();
          continue;
        }
        const todo = typeof next !== "string";
        try {
          if (!todo) {
            if (todos.tryTimed(id, next))
              await this.#calls.call(id, live, { type: next }, false, next);
          } else if (todos.tryFirst(id, next)) await this.#calls.call(id, live, next[0], true);
        } catch (e) {
          if (!(e instanceof Failed)) throw e;
          if (todo) todos.failFirst(id, e.said ?? FAULTY);
          else todos.timedFailed(id, next);
          held.write(id, "error", e.message);
          this.#health.faulty(id);
        }
        if (seconds() - began > 600) this.#health.well(id);
      }
    } catch (e) {
      if (e instanceof Stopped || signal.aborted || held.tasks.signal.aborted) return;
      if (e instanceof Gone) {
        held.write(id, "error", [e.message, ...(live.box?.lastWords ?? [])].join("\n"));
        if (e.message.includes("in time")) event = "BEAT_LOST";
      } else if (e instanceof Failed || e instanceof Refused) held.write(id, "error", e.message);
      else {
        // A fault of the engine's own: without this the strategy would stand still as running.
        log.error(`strategy ${id}`, e);
        held.write(id, "error", `the engine failed: ${nameOf(e)}: ${messageOf(e)}`);
      }
    }
    this.#act(id, held.move(id, event));
  }

  /** The process a strategy runs in now. */
  box(id: string): Box | null {
    return this.#held.live.get(id)?.box ?? null;
  }

  async stop(): Promise<void> {
    const { live, tasks } = this.#held;
    for (const one of live.values()) one.end.abort();
    await tasks.stop();
    await Promise.all([...live.values()].map(async (one) => one.box?.stop()));
  }
}
