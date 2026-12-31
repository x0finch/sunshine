// The engine's own storage: a SQLite file on the machine's own disk, made new at every start and never
// kept. What is kept is kept in D1, and only there: every change of a thing goes with what the engine
// reports, and the engine reads it all back when it starts. A state, its history and the report of
// both are one transaction.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, count, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { initial, step, type MachineName } from "@sunshine/shared/machine";
import type { PointMinute, StoredThing, SyncAnswer, Upload } from "@sunshine/shared/records";
import { Bus, CREATED, type Change } from "./bus.ts";
import {
  SCHEMA,
  counters,
  courses,
  history,
  lastPoints,
  marks,
  outbox,
  packages,
  points,
  things,
} from "./tables.ts";
import type { Kind, Kinds, Thing } from "./things.ts";
import { iso, logger } from "../util.ts";

const log = logger("engine.store");

// A later report of one of these replaces an earlier one still waiting to be sent. Not a thing: what is
// kept of one has to come in the order it was made, with what refers to it.
const REPLACED: ReadonlySet<string> = new Set(["order", "strategy", "version", "engine"]);
/** What is only to be kept, and need not reach the frontend at once: it goes with the next call that
 * there is a reason for, and of each thing only the latest is written. D1 counts every row written. */
const KEPT_ONLY = ["thing", "points", "dropPoints"];
/** The reports of one engine are numbered on from here, above those of every engine before it. */
const REVS_OF_ONE = 2 ** 32;
/** The most of a figure's course given at once, in characters of JSON: a value may be 8 KB, and the
 * engine has a few hundred megabytes for everything. */
export const HISTORY_CHARACTERS = 2_000_000;
/** The most of a figure's minute in one report, in characters of JSON: a call carries a million. */
const MINUTE_PART_BYTES = 100_000;
/** Rows written in one statement when what was kept is read back. */
const ROWS_AT_ONCE = 500;

/** A submitted package as the frontend hands it over. */
export type Package = SyncAnswer["packages"][number];
/** How the points of a figure are read back from where they are kept. */
export type ReadPoints = (
  strategy: string,
  field: string,
  since: string,
  most: number,
) => Promise<ReadBack>;
/** A figure's course as it is read back, the oldest first; `cut` where there is more before it. */
export interface ReadBack {
  points: [string, unknown][];
  cut: boolean;
}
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

/** As it is now: whoever holds the thing goes on with it. */
const copy = (thing: Thing<Kind>): Thing<Kind> => structuredClone(thing);

/** In parts of so many, for statements that write many rows. */
const inParts = <T>(rows: T[]): T[][] => {
  const parts: T[][] = [];
  for (let i = 0; i < rows.length; i += ROWS_AT_ONCE) parts.push(rows.slice(i, i + ROWS_AT_ONCE));
  return parts;
};

export class Store {
  readonly now: () => Date;
  /** Says every change of a state. */
  readonly bus = new Bus();
  /** Called when there is something new to tell the frontend. */
  reported: () => void = () => {};
  readonly #read: ReadPoints;
  readonly #folder: string;
  readonly #client: Database;
  readonly #db;
  #historyOf: ReadonlySet<string> = new Set();
  #generation = 0;
  #closed = false;
  #deep = false;
  /** Of each strategy, how often its points were dropped: a course read while they were is not kept. */
  readonly #drops = new Map<string, number>();
  /** What is to be done once it is all stored. */
  #afterwards: (() => void)[] = [];

  constructor(
    now: () => Date,
    read: ReadPoints = () => Promise.resolve({ points: [], cut: false }),
  ) {
    this.now = now;
    this.#read = read;
    // A folder of its own that only this user may enter: package code runs under other users. Not
    // the volume: nothing here outlives the engine, and memory is kept for the strategies.
    this.#folder = mkdtempSync(join(tmpdir(), "sunshine-engine-"));
    this.#client = new Database(join(this.#folder, "engine.db"));
    // Nothing here is to survive a cut of power, so nothing waits for the disk; a transaction is
    // still taken back whole.
    this.#client.run("PRAGMA journal_mode = MEMORY");
    this.#client.run("PRAGMA synchronous = OFF");
    this.#client.exec(SCHEMA);
    this.#db = drizzle({ client: this.#client });
  }

  /** Takes in what was kept, before anything else is read or stored. */
  load(loaded: Loaded): void {
    this.#live();
    this.#generation = loaded.generation;
    const thingRows = loaded.things.map((t) => ({
      machine: t.machine,
      id: t.id,
      state: t.state,
      data: JSON.stringify(t.data),
      steps: t.steps ?? 0,
    }));
    const historyRows = loaded.history.rows.map((r) => ({
      machine: r.machine,
      id: r.id,
      event: r.event,
      toState: r.to,
    }));
    const counterRows = Object.entries(loaded.counters).map(([name, value]) => ({ name, value }));
    const packageRows = loaded.packages.map((p) => ({
      id: p.id,
      seq: p.seq,
      package: p.package,
      data: JSON.stringify(p),
    }));
    this.tx(() => {
      for (const part of inParts(thingRows)) this.#db.insert(things).values(part).run();
      for (const part of inParts(historyRows)) this.#db.insert(history).values(part).run();
      for (const part of inParts(counterRows)) this.#db.insert(counters).values(part).run();
      for (const part of inParts(packageRows)) this.#db.insert(packages).values(part).run();
      this.#mark("rev", loaded.generation * REVS_OF_ONE);
      this.#mark("lastPackage", loaded.lastPackage);
    });
    this.#historyOf = new Set(loaded.history.machines);
  }

  /** The number this engine was given when it started; its calls come with it. */
  get generation(): number {
    return this.#generation;
  }

  /** From here on nothing is read or stored: whatever still runs fails at its next step. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#client.close();
    rmSync(this.#folder, { recursive: true, force: true });
  }

  #live(): void {
    if (this.#closed) throw new Error("the store is closed");
  }

  #markOf(name: string): number {
    const row = this.#db.select().from(marks).where(eq(marks.name, name)).get();
    return row?.value ?? 0;
  }
  #mark(name: string, value: number): void {
    this.#db
      .insert(marks)
      .values({ name, value })
      .onConflictDoUpdate({ target: marks.name, set: { value } })
      .run();
  }

  /** All of `work` is stored or none of it. It waits for nothing. */
  tx<T>(work: () => T): T {
    this.#live();
    if (this.#deep) return work();
    this.#client.run("BEGIN IMMEDIATE");
    this.#deep = true;
    let made: T;
    try {
      made = work();
      this.#client.run("COMMIT");
    } catch (e) {
      this.#afterwards = [];
      this.#client.run("ROLLBACK");
      throw e;
    } finally {
      this.#deep = false;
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
      this.#client.run("SAVEPOINT heard");
      try {
        hear(change);
      } catch (e) {
        this.#afterwards.length = waiting;
        this.#client.run("ROLLBACK TO heard");
        failed(who, e);
      }
      this.#client.run("RELEASE heard");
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

  #row(machine: string, id: string) {
    const where = and(eq(things.machine, machine), eq(things.id, id));
    return this.#db.select().from(things).where(where).get();
  }

  get<K extends Kind>(machine: K, id: string): Thing<K> | null {
    this.#live();
    const row = this.#row(machine, id);
    return row ? { machine, id, state: row.state, data: JSON.parse(row.data) as Kinds[K] } : null;
  }

  /** One that is known to be there. */
  the<K extends Kind>(machine: K, id: string): Thing<K> {
    const thing = this.get(machine, id);
    if (thing === null) throw new Error(`no ${machine} ${id}`);
    return thing;
  }

  all<K extends Kind>(machine: K, ...states: string[]): Thing<K>[] {
    this.#live();
    const ofMachine = eq(things.machine, machine);
    const where = states.length ? and(ofMachine, inArray(things.state, states)) : ofMachine;
    const rows = this.#db.select().from(things).where(where).orderBy(asc(things.id)).all();
    return rows.map((r) => ({
      machine,
      id: r.id,
      state: r.state,
      data: JSON.parse(r.data) as Kinds[K],
    }));
  }

  /** Puts it as it is now, and reports it so that it is kept. */
  #put(machine: string, id: string, state: string, data: string, steps: number): void {
    this.#db
      .insert(things)
      .values({ machine, id, state, data, steps })
      .onConflictDoUpdate({ target: [things.machine, things.id], set: { state, data, steps } })
      .run();
    const key = JSON.stringify(`${machine}/${id}`);
    const kept = `{"id":${key},"state":${JSON.stringify(state)},"steps":${steps},"data":${data}}`;
    this.#keep(machine, id, kept);
  }

  create<K extends Kind>(machine: K, id: string, data: Kinds[K]): Thing<K> {
    const state = initial(machine);
    const thing: Thing<K> = { machine, id, state, data: structuredClone(data) };
    this.tx(() => {
      if (this.#row(machine, id)) throw new Error(`${machine} ${id} is there already`);
      this.#put(machine, id, state, JSON.stringify(data), 0);
      this.#say({ thing: copy(thing), event: CREATED, from: "", effects: [] });
    });
    return thing;
  }

  /** Stores a thing's data; its state changes only through `move`. */
  save<K extends Kind>(thing: Thing<K>): void {
    this.tx(() => {
      const row = this.#row(thing.machine, thing.id);
      if (row) this.#put(thing.machine, thing.id, row.state, JSON.stringify(thing.data), row.steps);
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
      // How many lines of history it has is kept with it, the new one counted. The frontend keeps
      // the history of every thing, each line once by its number.
      const moves = before !== thing.state;
      const had = this.#row(machine, id)?.steps ?? 0;
      const steps = moves ? had + 1 : had;
      this.#put(machine, id, thing.state, JSON.stringify(thing.data), steps);
      if (moves) this.#line(machine, id, steps, event, before, thing.state);
      this.#say({ thing: copy(thing), event, from: before, effects: next.effects });
    });
    return next.effects;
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
    if (this.#historyOf.has(machine))
      this.#db.insert(history).values({ machine, id, event, toState: after }).run();
    this.report("transition", { machine, id, seq, event, from: before, to: after, at });
  }

  /** How it went, for one whose history is read back; it raises for any other. */
  history(machine: string, id: string): [event: string, to: string][] {
    this.#live();
    if (!this.#historyOf.has(machine))
      throw new Error(`the history of ${machine} is not kept here`);
    const where = and(eq(history.machine, machine), eq(history.id, id));
    const rows = this.#db.select().from(history).where(where).orderBy(asc(history.n)).all();
    return rows.map((r) => [r.event, r.toState]);
  }

  // The figures a strategy keeps the history of.

  /** Keeps a point, unless the figure is as it was last; when it is of, or null. */
  addPoint(strategy: string, field: string, said: unknown): string | null {
    this.#live();
    // Whatever the strategy holds in the field: kept as JSON, and compared as JSON.
    const value = JSON.stringify(said);
    const figure = and(eq(lastPoints.strategy, strategy), eq(lastPoints.field, field));
    const last = this.#db.select().from(lastPoints).where(figure).get();
    if (last?.value === value) return null;
    const at = iso(this.now());
    this.tx(() => {
      this.#db
        .insert(lastPoints)
        .values({ strategy, field, value })
        .onConflictDoUpdate({ target: [lastPoints.strategy, lastPoints.field], set: { value } })
        .run();
      // Kept here until its minute is over, and sent then with the rest of that minute.
      const minute = at.slice(0, 16);
      this.#db
        .insert(points)
        .values({ strategy, field, at, value, minute, sent: false })
        .onConflictDoUpdate({ target: [points.strategy, points.field, points.at], set: { value } })
        .run();
    });
    return at;
  }

  /** Reports every minute that is over of the points not sent yet, a figure's minute in one: D1
   * writes a figure at most once a minute, however often the engine calls. What is said in a minute
   * that is not over waits for it. */
  closeMinutes(): void {
    this.#live();
    const current = iso(this.now()).slice(0, 16);
    const due = and(eq(points.sent, false), lt(points.minute, current));
    this.tx(() => {
      const rows = this.#db
        .select()
        .from(points)
        .where(due)
        .orderBy(asc(points.strategy), asc(points.field), asc(points.minute), asc(points.at))
        .all();
      // A figure's minute in one report, or in parts where it is too large for one: the frontend
      // takes them in, one after the other, as one minute.
      const parts: PointMinute[] = [];
      let size = 0;
      for (const r of rows) {
        const last = parts.at(-1);
        const point: [string, unknown] = [r.at, JSON.parse(r.value) as unknown];
        const pointSize = r.at.length + r.value.length + 4;
        const sameMinute =
          last?.strategy === r.strategy && last.name === r.field && last.minute === r.minute;
        if (sameMinute && size + pointSize <= MINUTE_PART_BYTES) {
          last.points.push(point);
          size += pointSize;
          continue;
        }
        parts.push({ strategy: r.strategy, name: r.field, minute: r.minute, points: [point] });
        size = pointSize;
      }
      for (const part of parts) this.report("points", part);
      this.#db.update(points).set({ sent: true }).where(due).run();
    });
  }

  dropPoints(strategy: string): void {
    this.tx(() => {
      this.#db.delete(lastPoints).where(eq(lastPoints.strategy, strategy)).run();
      this.#db.delete(points).where(eq(points.strategy, strategy)).run();
      this.#db.delete(courses).where(eq(courses.strategy, strategy)).run();
      this.report("dropPoints", { strategy });
    });
    const drops = this.#drops.get(strategy) ?? 0;
    this.#drops.set(strategy, drops + 1);
  }

  /** The newest since then, at most so many, the oldest first. D1 is read once for a figure, and again
   * only for more than it was read for: a strategy may ask at every call, and D1 counts every row
   * read. Every point the engine keeps is kept here as well. */
  async points(
    strategy: string,
    field: string,
    since: string,
    most: number,
  ): Promise<[string, unknown][]> {
    this.#live();
    const answered = this.#answered(strategy, field, since, most);
    if (!answered) await this.#readCourse(strategy, field, since, most);
    this.#live();
    // The newest first, as many as fit in what a strategy is given at once: a value may be 8 KB.
    const rows = this.#db.all<{ at: string; value: string }>(
      sql`SELECT at, value FROM (
            SELECT at, value, sum(length(at) + length(value) + 6) OVER (ORDER BY at DESC) given
            FROM ${points} WHERE strategy = ${strategy} AND field = ${field} AND at >= ${since}
            ORDER BY at DESC LIMIT ${most})
          WHERE given <= ${HISTORY_CHARACTERS} ORDER BY at DESC`,
    );
    return rows.reverse().map((r): [string, unknown] => [r.at, JSON.parse(r.value)]);
  }

  /** Whether what is here answers it: it is whole from then, or D1 answered with as many as were
   * asked for and there are at least that many here, all newer than any it did not send. */
  #answered(strategy: string, field: string, since: string, most: number): boolean {
    const ofCourse = and(eq(courses.strategy, strategy), eq(courses.field, field));
    const course = this.#db.select().from(courses).where(ofCourse).get();
    if (!course) return false;
    if (course.since <= since) return true;
    if (!course.cut) return false;
    // Cut, what is here is all newer than what was not given: enough of it answers any earlier since.
    const held = this.#db.get<{ n: number; size: number | null }>(
      sql`SELECT count(*) n, sum(length(at) + length(value) + 6) size FROM ${points}
          WHERE strategy = ${strategy} AND field = ${field}`,
    );
    return (held?.n ?? 0) >= most || (held?.size ?? 0) >= HISTORY_CHARACTERS;
  }

  /** A figure's course from D1, kept here with what the engine kept itself. */
  async #readCourse(strategy: string, field: string, since: string, most: number): Promise<void> {
    const drops = this.#drops.get(strategy) ?? 0;
    const readBack = await this.#read(strategy, field, since, most);
    // Taken off while it was read: what was read is of no strategy any more.
    if (this.#closed || (this.#drops.get(strategy) ?? 0) !== drops) return;
    const kept = readBack.points;
    const rows = kept.map(([at, said]) => {
      const minute = at.slice(0, 16);
      const value = JSON.stringify(said);
      return { strategy, field, at, value, minute, sent: true };
    });
    // Cut where there was more, it is whole only from its oldest point on.
    const cut = readBack.cut && kept.length > 0;
    const from = cut ? kept[0]![0] : since;
    this.tx(() => {
      for (const part of inParts(rows))
        this.#db.insert(points).values(part).onConflictDoNothing().run();
      this.#db
        .insert(courses)
        .values({ strategy, field, since: from, cut })
        .onConflictDoUpdate({
          target: [courses.strategy, courses.field],
          set: { since: from, cut },
        })
        .run();
    });
  }

  /** Numbers given out from now on are above this one. */
  atLeast(name: string, n: number): void {
    this.#live();
    this.#db
      .insert(counters)
      .values({ name, value: n })
      .onConflictDoUpdate({
        target: counters.name,
        set: { value: sql`max(${counters.value}, excluded.value)` },
      })
      .run();
  }

  next(name: string): number {
    this.#live();
    const row = this.#db.select().from(counters).where(eq(counters.name, name)).get();
    const value = Math.max(row?.value ?? 0, 1000) + 1;
    this.#db
      .insert(counters)
      .values({ name, value })
      .onConflictDoUpdate({ target: counters.name, set: { value } })
      .run();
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
      if (REPLACED.has(kind)) {
        const same = and(eq(outbox.kind, kind), eq(outbox.id, id), eq(outbox.state, "buffered"));
        this.#db.delete(outbox).where(same).run();
      }
      const rev = this.#markOf("rev") + 1;
      this.#mark("rev", rev);
      this.#db
        .insert(outbox)
        .values({ rev, state: initial("upload"), kind, id, data })
        .run();
    });
    if (!KEPT_ONLY.includes(kind)) this.reported();
  }

  /** Moves every report the event concerns; one that is stored at the frontend goes. */
  uploads(event: string): void {
    this.tx(() => {
      const states = this.#db.selectDistinct({ state: outbox.state }).from(outbox).all();
      for (const { state } of states) {
        const next = this.step("upload", state, event);
        if (next === null) continue;
        const inState = eq(outbox.state, state);
        if (next.effects.includes("deleteLocalCopy")) this.#db.delete(outbox).where(inState).run();
        else this.#db.update(outbox).set({ state: next.state }).where(inState).run();
      }
    });
  }

  /** The oldest reports, at most this many and this large, now on their way. */
  takeUploads(count: number, size: number): Upload[] {
    const next = this.step("upload", "buffered", "LINK_UP")!;
    return this.tx(() => {
      const waiting = this.#db
        .select()
        .from(outbox)
        .where(eq(outbox.state, "buffered"))
        .orderBy(asc(outbox.rev))
        .limit(count)
        .all();
      const out: Upload[] = [];
      const taken: number[] = [];
      let left = size;
      for (const r of waiting) {
        left -= r.data.length;
        if (left < 0 && out.length) break;
        out.push({ rev: r.rev, kind: r.kind, data: JSON.parse(r.data) as unknown } as Upload);
        taken.push(r.rev);
      }
      for (const part of inParts(taken))
        this.#db.update(outbox).set({ state: next.state }).where(inArray(outbox.rev, part)).run();
      return out;
    });
  }

  waitingUploads(): number {
    this.#live();
    const row = this.#db.select({ n: count() }).from(outbox).get();
    return row?.n ?? 0;
  }

  /** How many reports wait that are a reason to call the frontend now. */
  urgentUploads(): number {
    this.#live();
    const where = and(eq(outbox.state, "buffered"), notInArray(outbox.kind, KEPT_ONLY));
    const row = this.#db.select({ n: count() }).from(outbox).where(where).get();
    return row?.n ?? 0;
  }

  // Submitted packages, which never change.

  addPackage(p: Package): boolean {
    this.#live();
    const there = this.#db.select().from(packages).where(eq(packages.id, p.id)).get();
    if (there) return false;
    const row = { id: p.id, seq: p.seq, package: p.package, data: JSON.stringify(p) };
    this.tx(() => {
      this.#db.insert(packages).values(row).run();
      const last = this.#markOf("lastPackage");
      this.#mark("lastPackage", Math.max(last, p.seq));
    });
    return true;
  }

  package(id: string): Package | null {
    this.#live();
    const row = this.#db.select().from(packages).where(eq(packages.id, id)).get();
    return row ? (JSON.parse(row.data) as Package) : null;
  }

  /** Nothing of a draft is kept: its files, its state, what became of it. */
  forgetPackage(id: string): void {
    this.tx(() => {
      this.#db.delete(packages).where(eq(packages.id, id)).run();
      const lines = and(eq(history.machine, "packageVersion"), eq(history.id, id));
      this.#db.delete(history).where(lines).run();
      const kept = this.#row("packageVersion", id);
      if (!kept) return;
      const thing = and(eq(things.machine, "packageVersion"), eq(things.id, id));
      this.#db.delete(things).where(thing).run();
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
    const rows = this.#db
      .select({ id: packages.id })
      .from(packages)
      .where(eq(packages.package, name))
      .orderBy(asc(packages.seq))
      .all();
    return rows.map((r) => r.id);
  }

  /** Notes that this one was handed over and is no version, so that it is not asked for again. */
  passPackage(seq: number, _given: unknown): void {
    this.#live();
    const last = this.#markOf("lastPackage");
    this.#mark("lastPackage", Math.max(last, seq));
  }

  lastPackage(): number {
    this.#live();
    return this.#markOf("lastPackage");
  }
}
