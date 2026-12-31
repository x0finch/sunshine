// The engine's own storage, in memory. What is kept is kept in D1, and only there: every change of a
// thing goes with what the engine reports, and the engine reads it all back when it starts. A state,
// its history and the report of both are one transaction.
import { initial, step, type MachineName } from "@sunshine/shared/machine";
import type { StoredThing, SyncAnswer, Upload } from "@sunshine/shared/records";
import { Bus, CREATED, type Change } from "./bus.ts";
import type { Kind, Kinds, Thing } from "./things.ts";
import { iso, logger } from "../util.ts";

const log = logger("engine.store");

// A later report of one of these replaces an earlier one still waiting to be sent. Not a thing: what is
// kept of one has to come in the order it was made, with what refers to it.
const REPLACED: ReadonlySet<string> = new Set(["order", "strategy", "version", "engine"]);
/** What is only to be kept, and need not reach the frontend at once: it goes with the next call that
 * there is a reason for, and of each thing only the latest is written. D1 counts every row written. */
const KEPT_ONLY: ReadonlySet<string> = new Set(["thing", "point", "dropPoints"]);
/** The most points of a figure's course held in memory. */
const COURSE_POINTS = 20_000;
/** The reports of one engine are numbered on from here, above those of every engine before it. */
const REVS_OF_ONE = 2 ** 32;

/** A submitted package as the frontend hands it over. */
export type Package = SyncAnswer["packages"][number];
/** How the points of a figure are read back from where they are kept. */
export type ReadPoints = (
  strategy: string,
  field: string,
  since: string,
  most: number,
) => Promise<[string, number][]>;
/** What the engine reads back when it starts. */
export interface Loaded {
  generation: number;
  things: StoredThing[];
  /** Whose history is read back, and that history, in its order. Of other machines the engine keeps
   * none: the frontend has it. */
  history: {
    machines: string[];
    rows: { machine: string; id: string; event: string; to: string }[];
  };
  /** The highest number given out of each. */
  counters: Record<string, number>;
  packages: Package[];
  /** The last package version taken in, or passed over. */
  lastPackage: number;
}
type Guards = Record<string, boolean>;
interface Kept {
  state: string;
  /** JSON. */
  data: string;
}
interface Report {
  rev: number;
  state: string;
  kind: string;
  id: string;
  /** JSON. */
  data: string;
}

/** As it is now: whoever holds the thing goes on with it. */
const copy = (thing: Thing<Kind>): Thing<Kind> => structuredClone(thing);

export class Store {
  readonly now: () => Date;
  /** Says every change of a state. */
  readonly bus = new Bus();
  /** Called when there is something new to tell the frontend. */
  reported: () => void = () => {};
  readonly #read: ReadPoints;
  readonly #things = new Map<string, Map<string, Kept>>();
  readonly #history = new Map<string, [event: string, to: string][]>();
  #historyOf: ReadonlySet<string> = new Set();
  /** Of each thing, how many lines of its history there are. */
  readonly #steps = new Map<string, number>();
  readonly #outbox = new Map<number, Report>();
  readonly #counters = new Map<string, number>();
  readonly #packages = new Map<string, Package>();
  readonly #last = new Map<string, number>();
  /** Of each figure a strategy asked the course of, what was read back and every point kept since:
   * asked again, it is answered from here and D1 is asked nothing. `since`: from when it is whole. */
  readonly #courses = new Map<string, { since: string; points: [string, number][] }>();
  #lastPackage = 0;
  #rev = 0;
  #generation = 0;
  #closed = false;
  #deep = false;
  /** How to take back what this transaction did, step by step; null outside one. */
  #undo: (() => void)[] | null = null;
  /** What is to be done once it is all stored. */
  #afterwards: (() => void)[] = [];

  constructor(now: () => Date, read: ReadPoints = () => Promise.resolve([])) {
    this.now = now;
    this.#read = read;
  }

  /** Takes in what was kept, before anything else is read or stored. */
  load(loaded: Loaded): void {
    this.#live();
    this.#generation = loaded.generation;
    this.#rev = loaded.generation * REVS_OF_ONE;
    for (const t of loaded.things) {
      this.#of(t.machine).set(t.id, { state: t.state, data: JSON.stringify(t.data) });
      this.#steps.set(`${t.machine}/${t.id}`, t.steps ?? 0);
    }
    this.#historyOf = new Set(loaded.history.machines);
    for (const { machine, id, event, to } of loaded.history.rows)
      this.#lineOf(machine, id).push([event, to]);
    for (const [name, value] of Object.entries(loaded.counters)) this.#counters.set(name, value);
    for (const p of loaded.packages) this.#packages.set(p.id, p);
    this.#lastPackage = loaded.lastPackage;
  }

  /** The number this engine was given when it started; its calls come with it. */
  get generation(): number {
    return this.#generation;
  }

  /** From here on nothing is read or stored: whatever still runs fails at its next step. */
  close(): void {
    this.#closed = true;
  }

  #live(): void {
    if (this.#closed) throw new Error("the store is closed");
  }

  #of(machine: string): Map<string, Kept> {
    const found = this.#things.get(machine);
    if (found) return found;
    const made = new Map<string, Kept>();
    this.#things.set(machine, made);
    return made;
  }
  #lineOf(machine: string, id: string): [string, string][] {
    const key = `${machine}/${id}`;
    const found = this.#history.get(key);
    if (found) return found;
    const made: [string, string][] = [];
    this.#history.set(key, made);
    return made;
  }

  /** Does it, and notes how to take it back while a transaction is open. */
  #change(work: () => void, back: () => void): void {
    this.#live();
    work();
    this.#undo?.push(back);
  }
  /** Takes back what was done since the transaction had this many steps. */
  #back(to: number): void {
    const undo = this.#undo!;
    while (undo.length > to) undo.pop()!();
  }

  /** All of `work` is stored or none of it. It waits for nothing. */
  tx<T>(work: () => T): T {
    this.#live();
    if (this.#deep) return work();
    this.#deep = true;
    this.#undo = [];
    let made: T;
    try {
      made = work();
    } catch (e) {
      this.#afterwards = [];
      this.#back(0);
      throw e;
    } finally {
      this.#deep = false;
      this.#undo = null;
    }
    for (const then of this.#afterwards.splice(0)) then();
    return made;
  }

  /** Has everyone hear of a change, each apart: one that fails takes back only what it stored itself,
   * and neither stops the change nor keeps another from hearing. */
  #say(change: Change): void {
    const { machine, id } = change.thing;
    const { within, after } = this.bus.heardBy(change);
    const failed = (who: string, e: unknown): void =>
      log.error(`${who} could not take in ${change.event} of ${machine} ${id}`, e);
    for (const { who, hear } of within) {
      const waiting = this.#afterwards.length;
      const mark = this.#undo!.length;
      try {
        hear(change);
      } catch (e) {
        this.#afterwards.length = waiting;
        this.#back(mark);
        failed(who, e);
      }
    }
    for (const { who, hear } of after)
      this.#afterwards.push(() => {
        try {
          hear(change);
        } catch (e) {
          failed(who, e);
        }
      });
  }

  step(machine: MachineName, state: string, event: string, guards: Guards = {}) {
    return step(machine, state, event, guards);
  }

  get<K extends Kind>(machine: K, id: string): Thing<K> | null {
    this.#live();
    const kept = this.#things.get(machine)?.get(id);
    return kept
      ? { machine, id, state: kept.state, data: JSON.parse(kept.data) as Kinds[K] }
      : null;
  }

  /** One that is known to be there. */
  the<K extends Kind>(machine: K, id: string): Thing<K> {
    const thing = this.get(machine, id);
    if (thing === null) throw new Error(`no ${machine} ${id}`);
    return thing;
  }

  all<K extends Kind>(machine: K, ...states: string[]): Thing<K>[] {
    this.#live();
    const ids = [...(this.#things.get(machine)?.keys() ?? [])].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return ids
      .map((id) => this.the(machine, id))
      .filter((t) => !states.length || states.includes(t.state));
  }

  /** Puts it as it is now, and reports it so that it is kept. */
  #put(machine: string, id: string, state: string, data: string): void {
    const of = this.#of(machine);
    const before = of.get(id);
    this.#change(
      () => of.set(id, { state, data }),
      () => (before ? of.set(id, before) : of.delete(id)),
    );
    const key = JSON.stringify(`${machine}/${id}`);
    const steps = this.#steps.get(`${machine}/${id}`) ?? 0;
    const kept = `{"id":${key},"state":${JSON.stringify(state)},"steps":${steps},"data":${data}}`;
    this.#keep(machine, id, kept);
  }

  create<K extends Kind>(machine: K, id: string, data: Kinds[K]): Thing<K> {
    const state = initial(machine);
    const thing: Thing<K> = { machine, id, state, data: structuredClone(data) };
    this.tx(() => {
      if (this.#things.get(machine)?.has(id)) throw new Error(`${machine} ${id} is there already`);
      this.#put(machine, id, state, JSON.stringify(data));
      this.#say({ thing: copy(thing), event: CREATED, from: "", effects: [] });
    });
    return thing;
  }

  /** Stores a thing's data; its state changes only through `move`. */
  save<K extends Kind>(thing: Thing<K>): void {
    this.tx(() => {
      const kept = this.#things.get(thing.machine)?.get(thing.id);
      if (kept) this.#put(thing.machine, thing.id, kept.state, JSON.stringify(thing.data));
    });
  }

  /** Stores the next state, `changes` to the data and the line of history together, then returns
   * the effects to run. Null when the event changes nothing. */
  move<K extends Kind>(
    thing: Thing<K>,
    event: string,
    guards: Guards = {},
    changes: Partial<Kinds[K]> = {},
  ): string[] | null {
    // Read again: another task may have moved it while the caller waited for something.
    Object.assign(thing, this.the(thing.machine, thing.id));
    const next = this.step(thing.machine, thing.state, event, guards);
    if (next === null) {
      log.info(`ignored ${event} of ${thing.machine} ${thing.id} in ${thing.state}`);
      return null;
    }
    const before = thing.state;
    const { machine, id } = thing;
    this.tx(() => {
      thing.state = next.state;
      Object.assign(thing.data, changes);
      // How many lines of history it has is kept with it, the new one counted.
      const moves = before !== thing.state;
      const seq = moves ? this.#nextStep(machine, id) : 0;
      this.#put(machine, id, thing.state, JSON.stringify(thing.data));
      if (moves) this.#line(machine, id, seq, event, before, thing.state);
      this.#say({ thing: copy(thing), event, from: before, effects: next.effects });
    });
    return next.effects;
  }

  /** The number of a thing's next line of history. The frontend keeps the history of every thing,
   * each line once by its number. */
  #nextStep(machine: string, id: string): number {
    const key = `${machine}/${id}`;
    const had = this.#steps.get(key);
    const seq = (had ?? 0) + 1;
    this.#change(
      () => this.#steps.set(key, seq),
      () => (had === undefined ? this.#steps.delete(key) : this.#steps.set(key, had)),
    );
    return seq;
  }

  #line(
    machine: string,
    id: string,
    seq: number,
    event: string,
    before: string,
    after: string,
  ): void {
    const at = iso(this.now());
    this.tx(() => {
      if (this.#historyOf.has(machine)) {
        const line = this.#lineOf(machine, id);
        this.#change(
          () => line.push([event, after]),
          () => line.pop(),
        );
      }
      this.report("transition", { machine, id, seq, event, from: before, to: after, at });
    });
  }

  /** How it went, for one whose history is read back; it raises for any other. */
  history(machine: string, id: string): [event: string, to: string][] {
    this.#live();
    if (!this.#historyOf.has(machine))
      throw new Error(`the history of ${machine} is not kept here`);
    return [...(this.#history.get(`${machine}/${id}`) ?? [])];
  }

  // The figures a strategy keeps the history of.

  /** Keeps a point, unless the figure is as it was last; when it is of, or null. */
  addPoint(strategy: string, field: string, value: number): string | null {
    const key = `${strategy}/${field}`;
    const before = this.#last.get(key);
    if (before === value) return null;
    const at = iso(this.now());
    this.tx(() => {
      this.#change(
        () => this.#last.set(key, value),
        () => (before === undefined ? this.#last.delete(key) : this.#last.set(key, before)),
      );
      const course = this.#courses.get(key);
      if (course)
        this.#change(
          () => course.points.push([at, value]),
          () => course.points.pop(),
        );
      this.report("point", { strategy, name: field, at, value });
    });
    return at;
  }

  dropPoints(strategy: string): void {
    this.tx(() => {
      for (const key of [...this.#last.keys()].filter((k) => k.startsWith(`${strategy}/`))) {
        const before = this.#last.get(key)!;
        this.#change(
          () => this.#last.delete(key),
          () => this.#last.set(key, before),
        );
      }
      for (const key of [...this.#courses.keys()].filter((k) => k.startsWith(`${strategy}/`))) {
        const before = this.#courses.get(key)!;
        this.#change(
          () => this.#courses.delete(key),
          () => this.#courses.set(key, before),
        );
      }
      this.report("dropPoints", { strategy });
    });
  }

  /** The newest since then, at most so many, the oldest first. D1 is read once for a figure, and for
   * an earlier `since` than it was read from: a strategy may ask at every call, and D1 counts every
   * row read. Every point the engine keeps afterwards is added here. */
  async points(
    strategy: string,
    field: string,
    since: string,
    most: number,
  ): Promise<[string, number][]> {
    this.#live();
    const key = `${strategy}/${field}`;
    const known = this.#courses.get(key);
    const whole = known !== undefined && known.since <= since;
    const course = whole ? known : await this.#readCourse(strategy, field, since, most);
    // No more is held of it than this; what is cut off is read again if it is asked for.
    if (course.points.length > COURSE_POINTS) {
      course.points.splice(0, course.points.length - COURSE_POINTS);
      course.since = course.points[0]![0];
    }
    const asked = course.points.filter(([at]) => at >= since);
    return asked.slice(-most);
  }

  /** A figure's course from D1, with what is on its way there, kept for the next time. */
  async #readCourse(
    strategy: string,
    field: string,
    since: string,
    most: number,
  ): Promise<{ since: string; points: [string, number][] }> {
    const kept = await this.#read(strategy, field, since, most);
    const byTime = new Map(kept);
    for (const r of this.#outbox.values()) {
      if (r.kind !== "point") continue;
      const p = JSON.parse(r.data) as { strategy: string; name: string; at: string; value: number };
      if (p.strategy === strategy && p.name === field && p.at >= since) byTime.set(p.at, p.value);
    }
    const points = [...byTime].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    // Cut at `most`, it is whole only from its oldest point on.
    const cut = kept.length >= most;
    const oldest = points[0]?.[0] ?? since;
    const course = { since: cut ? oldest : since, points };
    this.#courses.set(`${strategy}/${field}`, course);
    return course;
  }

  /** Numbers given out from now on are above this one. */
  atLeast(name: string, n: number): void {
    this.#live();
    this.#counters.set(name, Math.max(this.#counters.get(name) ?? 0, n));
  }

  next(name: string): number {
    const before = this.#counters.get(name);
    const value = Math.max(before ?? 0, 1000) + 1;
    this.#change(
      () => this.#counters.set(name, value),
      () => (before === undefined ? this.#counters.delete(name) : this.#counters.set(name, before)),
    );
    return value;
  }

  // What the frontend is told.

  report<U extends Upload["kind"]>(kind: U, data: Extract<Upload, { kind: U }>["data"]): void {
    const id = "id" in data ? String(data.id) : "";
    this.#add(kind, id, JSON.stringify(data));
  }
  /** What is kept of a thing, as it is now. */
  #keep(machine: string, id: string, data: string): void {
    this.#add("thing", `${machine}/${id}`, data);
  }
  #add(kind: string, id: string, data: string): void {
    this.tx(() => {
      if (REPLACED.has(kind))
        for (const r of [...this.#outbox.values()])
          if (r.kind === kind && r.id === id && r.state === "buffered")
            this.#change(
              () => this.#outbox.delete(r.rev),
              () => this.#outbox.set(r.rev, r),
            );
      const rev = this.#rev + 1;
      const report: Report = { rev, state: initial("upload"), kind, id, data };
      this.#change(
        () => {
          this.#rev = rev;
          this.#outbox.set(rev, report);
        },
        () => {
          this.#rev = rev - 1;
          this.#outbox.delete(rev);
        },
      );
    });
    if (!KEPT_ONLY.has(kind)) this.reported();
  }

  /** Moves every report the event concerns; one that is stored at the frontend goes. */
  uploads(event: string): void {
    this.#live();
    const moves = new Map<string, ReturnType<typeof step>>();
    for (const r of [...this.#outbox.values()]) {
      if (!moves.has(r.state)) moves.set(r.state, this.step("upload", r.state, event));
      const next = moves.get(r.state)!;
      if (next === null) continue;
      if (next.effects.includes("deleteLocalCopy")) this.#outbox.delete(r.rev);
      else r.state = next.state;
    }
  }

  /** The oldest reports, at most this many and this large, now on their way. */
  takeUploads(count: number, size: number): Upload[] {
    this.#live();
    const out: Upload[] = [];
    const next = this.step("upload", "buffered", "LINK_UP")!;
    let left = size;
    const waiting = [...this.#outbox.values()]
      .filter((r) => r.state === "buffered")
      .sort((a, b) => a.rev - b.rev)
      .slice(0, count);
    for (const r of waiting) {
      left -= r.data.length;
      if (left < 0 && out.length) break;
      out.push({ rev: r.rev, kind: r.kind, data: JSON.parse(r.data) as unknown } as Upload);
      r.state = next.state;
    }
    return out;
  }

  waitingUploads(): number {
    this.#live();
    return this.#outbox.size;
  }

  /** How many reports wait that are a reason to call the frontend now. */
  urgentUploads(): number {
    this.#live();
    let n = 0;
    for (const r of this.#outbox.values())
      if (r.state === "buffered" && !KEPT_ONLY.has(r.kind)) n++;
    return n;
  }

  // Submitted packages, which never change.

  addPackage(p: Package): boolean {
    if (this.#packages.has(p.id)) return false;
    const last = this.#lastPackage;
    this.#change(
      () => {
        this.#packages.set(p.id, p);
        this.#lastPackage = Math.max(last, p.seq);
      },
      () => {
        this.#packages.delete(p.id);
        this.#lastPackage = last;
      },
    );
    return true;
  }

  package(id: string): Package | null {
    this.#live();
    return this.#packages.get(id) ?? null;
  }

  /** Nothing of a draft is kept: its files, its state, what became of it. */
  forgetPackage(id: string): void {
    this.tx(() => {
      const p = this.#packages.get(id);
      if (p)
        this.#change(
          () => this.#packages.delete(id),
          () => this.#packages.set(id, p),
        );
      const line = this.#history.get(`packageVersion/${id}`);
      if (line)
        this.#change(
          () => this.#history.delete(`packageVersion/${id}`),
          () => this.#history.set(`packageVersion/${id}`, line),
        );
      const of = this.#of("packageVersion");
      const kept = of.get(id);
      if (kept === undefined) return;
      this.#change(
        () => of.delete(id),
        () => of.set(id, kept),
      );
      const key = `packageVersion/${id}`;
      this.#keep(
        "packageVersion",
        id,
        `{"id":${JSON.stringify(key)},"state":"","data":null,"gone":true}`,
      );
    });
  }

  versionsOf(name: string): string[] {
    this.#live();
    return [...this.#packages.values()]
      .filter((p) => p.package === name)
      .sort((a, b) => a.seq - b.seq)
      .map((p) => p.id);
  }

  /** Notes that this one was handed over and is no version, so that it is not asked for again. */
  passPackage(seq: number, _given: unknown): void {
    const last = this.#lastPackage;
    this.#change(
      () => (this.#lastPackage = Math.max(last, seq)),
      () => (this.#lastPackage = last),
    );
  }

  lastPackage(): number {
    this.#live();
    return this.#lastPackage;
  }
}
