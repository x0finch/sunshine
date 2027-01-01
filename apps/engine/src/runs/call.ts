// One call into a strategy: it sees a snapshot, and what it did is stored whole or not at all.
import { paramsOf, type Manifest } from "@sunshine/strategy/package";
import { MOST_POINT_BYTES, type RunRecord } from "@sunshine/shared/records";
import { granted } from "@sunshine/strategy/use";
import type { Said } from "../box/box.ts";
import type { Capabilities } from "../capabilities/capabilities.ts";
import type { Orders } from "../orders/orders.ts";
import type { Action } from "../store/things.ts";
import { Failed, iso, messageOf, NoAnswer, Refused, unless, object } from "../util.ts";
import type { Health } from "./health.ts";
import type { Held, Live, Run } from "./held.ts";
import { Recording, whyOf } from "./record.ts";
import { onward, written, type Timetable } from "./timetable.ts";
import type { Todos } from "./todos.ts";

const MOST_BYTES = 200_000;
/** Of what a strategy does in one call. */
const MOST_DID = 500;
/** Characters of what a strategy says that are told in the first line. */
const FIRST_LINE = 40;
/** How often a strategy may read in a minute. The four it had so far take 20 at most, and one that
 * reads years of prices once a day some 60; what OKX allows is shared with the orders. */
export const MOST_READS = 300;
/** Points of its history a strategy gets at once. */
const MOST_POINTS = 10_000;
export const FAULTY = "它的代码出错了，日志里有详情";
/** Why a call ended that was stopped for something else. */
const STOPPED = "换了版本或下线，这次停在一半";

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));
/** What the code raised, without where in it: that is in the log. */
const firstLine = (e: Error): string => e.message.split("\n")[0] ?? "";

export type Store = Calls["store"];

export class Calls {
  readonly #held: Held;
  readonly #todos: Todos;
  readonly #health: Health;
  readonly #capabilities: Capabilities;
  /** Stores what a call did: this part's own `store`, as whoever put the parts together hands it in. */
  readonly #store: Store;
  /** When each strategy read something, within the last minute. */
  readonly #read = new Map<string, number[]>();
  /** The figures, of each strategy, whose value is too large to keep now: it was told so. */
  readonly #tooLarge = new Set<string>();

  constructor(
    ...[held, todos, health, capabilities, store]: [Held, Todos, Health, Capabilities, Store]
  ) {
    this.#held = held;
    this.#todos = todos;
    this.#health = health;
    this.#capabilities = capabilities;
    this.#store = store;
  }

  #context(run: Run): object {
    const d = run.data;
    const m = d.manifest;
    const now = iso(this.#held.store.now());
    const tools = granted(m.use).map((g) => g.path);
    return { now, state: { ...d.memory, ...d.params }, tools };
  }

  /** `first`: this is the first thing of the strategy's list, crossed off with the answer. `timed`: the
   * timed action this call is for, which moves on with what the call did. */
  async call(id: string, live: Live, action: Action, first = false, timed?: string): Promise<void> {
    const held = this.#held;
    const run = held.the(id);
    const { manifest } = run.data;
    // The owner may change one while it works: it is held to what it was given.
    const given = { ...run.data.params };
    const orders = held.orders.call(id);
    const [title, why] = whyOf(manifest, action, timed !== undefined);
    const record = new Recording(id, run.data.version, title, why, held.store.now());
    const before = { ...run.data.memory, ...given };

    /** What it asks for, as it is read and answered, for the record of the call. */
    const answers = async (what: string, given: unknown[]): Promise<unknown> => {
      const tool = what === "use" ? [given[0]].flat().join(".") : `历史 ${String(given[0])}`;
      const asked = given[1];
      const began = performance.now();
      try {
        const answer = await this.#answer(id, manifest, orders, what, given);
        record.read(tool, asked, answer, true, performance.now() - began);
        return answer;
      } catch (e) {
        record.read(tool, asked, messageOf(e), false, performance.now() - began);
        throw e;
      }
    };

    let said: Said;
    try {
      said = await unless(
        live.end.signal,
        live.box!.call("reduce", [action], {
          context: this.#context(run),
          answers,
          notes: (note) => record.heard(note),
          seconds: held.config.pace.call,
        }),
      );
    } catch (e) {
      // It raised, or did not answer in time: what it read and said until then is kept. One that
      // was stopped for something else, another version or being taken off, ends cut short. One
      // stopped with the engine is found cut short by the next (life.ts #cut).
      if (!held.tasks.signal.aborted) {
        const stopped = live.end.signal.aborted;
        const why = e instanceof Failed ? (e.said ?? firstLine(e)) : messageOf(e);
        this.#ended(id, record.ended(stopped ? "cut" : "failed", stopped ? STOPPED : why));
      }
      throw e;
    }
    try {
      this.#store(id, said, orders, first, given, timed ?? null);
      for (const ended of orders.follow()) this.#todos.heard(id, ended);
      record.did(said.did.slice(0, MOST_DID), manifest);
      record.changed(manifest, before, said.memory as Record<string, unknown>);
      const made = orders.made();
      if (made !== null) record.order(made);
      held.store.report("run", record.ended("done"));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      this.#ended(id, record.ended("failed", e.message));
      held.write(id, "error", `what ${action.type} did was not stored: ${e.message}`);
      this.#health.faulty(id);
      if (first) this.#todos.failFirst(id, FAULTY);
      if (timed !== undefined) this.#todos.timedFailed(id, timed);
    }
  }

  /** The call is over with nothing of it stored: its record is kept, and it is no longer one begun
   * (RunData `calling`). The run is read as it is now: the owner may have changed it meanwhile, such
   * as by putting on another version or taking it off. */
  #ended(id: string, record: RunRecord): void {
    const { store } = this.#held;
    const run = this.#held.get(id);
    // Saved before it is said: sent apart, a run may be lost with the engine, never said twice.
    store.tx(() => {
      if (run?.data.calling !== undefined) {
        delete run.data.calling;
        store.save(run);
      }
      store.report("run", record);
    });
  }

  /** One thing a strategy asks for in a call: a tool it may use, or the history of a field. */
  async #answer(
    id: string,
    manifest: Manifest,
    orders: ReturnType<Orders["call"]>,
    what: string,
    given: unknown[],
  ): Promise<unknown> {
    const held = this.#held;
    try {
      if (what === "use") {
        this.#counted(id);
        const { keys } = held.the(id).data;
        const caller = { keys, orders };
        return await this.#capabilities.use(manifest.use, given[0], given[1], caller);
      }
      if (what === "history") {
        const [field, since] = given;
        if (typeof field !== "string" || !manifest.state[field]?.history)
          throw new Refused(`manifest 的 state 没有写要记 ${String(field)} 的历史`);
        return held.store.points(id, field, String(since), MOST_POINTS);
      }
    } catch (e) {
      if (e instanceof NoAnswer) throw new Refused(e.message);
      throw e;
    }
    throw new Refused(`no such thing to ask: ${what}`);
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
    timed: string | null = null,
  ): void {
    const held = this.#held;
    const { store } = held;
    const run = held.the(id);
    const d = run.data;
    if (!object(said.memory) || bytes(said.memory) > MOST_BYTES)
      throw new Refused(`the state is an object of at most ${MOST_BYTES} bytes`);
    if (!Array.isArray(said.did) || !said.did.every(Array.isArray))
      throw new Refused("what it did is no list");
    const m = d.manifest;
    const memory = this.#mine(m, said.memory, given);
    const timetable = this.#timetable(run, said.did.slice(0, MOST_DID), timed);
    store.tx(() => {
      d.memory = memory;
      delete d.calling;
      if (timetable === undefined) delete d.timetable;
      else d.timetable = timetable;
      d.workedAt = iso(store.now());
      if (first) {
        const made = order.made();
        this.#todos.ended(run, true, made ? `已提出 #${made}，还要你签名` : "");
      }
      order.store();
      for (const did of said.did.slice(0, MOST_DID)) this.#do(run, did);
      this.#keep(run, m);
      store.save(run);
      const health = store.get("strategyHealth", id);
      if (health?.state === "failing") store.move(health, "WORKED");
      if (d.began !== null && d.has !== null) {
        const version = store.the("packageVersion", d.version);
        const result = Number((d.has - d.began).toFixed(8));
        if (version.data.result !== result) {
          version.data.result = result;
          store.save(version);
          held.telling.result(id, version.id);
        }
      }
      // Whatever something happened for is told at once; what the clock alone asked for may wait. A
      // line of its log and a message go their own way, at once.
      const happened = first || order.made() !== null;
      held.report(run, happened ? "now" : "moved");
    });
  }

  /** Its timetable after this call: the action it was for moves on, then what the strategy set with
   * ctx.cron, in the order it did. Raises Refused, before anything is stored, for what may not be. */
  #timetable(run: Run, did: unknown[][], timed: string | null): Timetable | undefined {
    const now = this.#held.store.now();
    // One that was taken off keeps no times, whatever it asks for while its orders end.
    if (run.state === "finishing") return undefined;
    const before = run.data.timetable ?? {};
    let table = timed === null ? before : onward(before, timed, now);
    for (const [what, name, when] of did)
      if (what === "cron") table = written(table, run.data.manifest, String(name), when, now);
    return table;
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

  /** Notes every figure whose history is kept, when it changed: whatever the strategy holds in it.
   * Only a number is drawn and counted. Nothing in it, or null, means that it is not known now. */
  #keep(run: Run, m: Manifest): void {
    const d = run.data;
    for (const [name, { history }] of Object.entries(m.state)) {
      const value = d.memory[name];
      if (!history || value === undefined || value === null) continue;
      const size = bytes(value);
      const figure = `${run.id}/${name}`;
      // Told once when it grows too large, not at every call: each line is written to D1.
      if (size > MOST_POINT_BYTES) {
        const told = `${name} 的值有 ${size} 字节，超过 ${MOST_POINT_BYTES} 字节，没有记进历史`;
        if (!this.#tooLarge.has(figure)) this.#held.write(run.id, "error", told);
        this.#tooLarge.add(figure);
        continue;
      }
      this.#tooLarge.delete(figure);
      const at = this.#held.store.addPoint(run.id, name, value);
      if (typeof value !== "number") continue;
      if (at !== null) this.#figure(run, name, value, at);
      else if (name === d.funds?.metric) d.has = value;
    }
  }
  #figure(run: Run, name: string, value: number, at: string): void {
    const d = run.data;
    if (name === d.funds?.metric) {
      d.has = value;
      d.began ??= value;
    }
    this.#held.telling.figure(run.id, name, at, value);
  }

  /** One thing a strategy did. */
  #do(run: Run, did: unknown[]): void {
    const d = run.data;
    const [what, a, b] = did;
    if (what === "notify" && typeof a === "string") {
      const more = typeof b === "string" ? b : "";
      // One that says it all in one long text has no first line.
      const [first, rest] = more || a.length <= FIRST_LINE ? [a, more] : ["有消息", a];
      this.#held.notices.say("alert", {
        ...{ tone: "says", what: first.slice(0, FIRST_LINE), of: d.manifest.name, lines: [] },
        quote: { from: "策略说的，平台没有核对", text: rest.slice(0, 500) },
        open: { label: "看策略", path: `/strategies/${run.id}` },
      });
    } else if (what === "log" && typeof a === "string") this.#held.write(run.id, "info", a);
    // Its times are in the timetable already (#timetable).
    else if (what === "cron") return;
    else throw new Refused(`nothing the platform knows: ${JSON.stringify(did).slice(0, 100)}`);
  }
}
