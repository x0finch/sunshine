// The engine's own storage. A state, its history and the report of both are one transaction.
import { Database } from "bun:sqlite";
import { initial, step, type MachineName } from "@sunshine/shared/machine";
import type { SyncAnswer, Upload } from "@sunshine/shared/records";
import { Bus, CREATED, type Change } from "./bus.ts";
import { carryOver, forgetClosed } from "./older.ts";
import type { Kind, Kinds, Thing } from "./things.ts";
import { iso, logger, plus } from "../util.ts";

const log = logger("engine.store");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS things (
  machine TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (machine, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS things_state ON things (machine, state);
CREATE TABLE IF NOT EXISTS history (
  machine TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
  fromState TEXT NOT NULL, toState TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (machine, id, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS packages (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, package TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  rev INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, kind TEXT NOT NULL,
  id TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_id ON outbox (kind, id);
CREATE TABLE IF NOT EXISTS points (
  strategy TEXT NOT NULL, field TEXT NOT NULL, at TEXT NOT NULL, value REAL NOT NULL,
  PRIMARY KEY (strategy, field, at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;
// A later report of one of these replaces an earlier one still waiting to be sent.
const REPLACED: ReadonlySet<string> = new Set(["order", "strategy", "version", "engine"]);

/** A submitted package as the frontend hands it over. */
export type Package = SyncAnswer["packages"][number];
/** How long a figure's history is kept for its strategy. */
const KEPT_DAYS = 400;
type Guards = Record<string, boolean>;
type Value = string | number | null;

/** As it is now: whoever holds the thing goes on with it. */
const copy = (thing: Thing<Kind>): Thing<Kind> => structuredClone(thing);

export class Store {
  readonly now: () => Date;
  /** Says every change of a state. */
  readonly bus = new Bus();
  /** Called when there is something new to tell the frontend. */
  reported: () => void = () => {};
  readonly #db: Database;
  #deep = false;
  /** What is to be done once it is all stored. */
  #afterwards: (() => void)[] = [];

  constructor(path: string, now: () => Date) {
    this.now = now;
    // One connection used from the engine's one thread; every write is on disk before the effect
    // it stands for.
    this.#db = new Database(path);
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA synchronous = FULL");
    carryOver(this.#db);
    this.#db.exec(SCHEMA);
    forgetClosed(this.#db);
  }

  /** From here on nothing is read or stored: whatever still runs fails at its next step. */
  close(): void {
    this.#db.close();
  }

  #rows<T>(sql: string, ...given: Value[]): T[] {
    return this.#db.query(sql).all(...given) as T[];
  }
  #row<T>(sql: string, ...given: Value[]): T | null {
    return this.#db.query(sql).get(...given) as T | null;
  }
  #run(sql: string, ...given: Value[]): number {
    return this.#db.query(sql).run(...given).changes;
  }

  /** All of `work` is stored or none of it. It waits for nothing. */
  tx<T>(work: () => T): T {
    if (this.#deep) return work();
    this.#db.run("BEGIN IMMEDIATE");
    this.#deep = true;
    let made: T;
    try {
      made = work();
      this.#db.run("COMMIT");
    } catch (e) {
      this.#afterwards = [];
      this.#db.run("ROLLBACK");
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
      this.#db.run("SAVEPOINT heard");
      try {
        hear(change);
      } catch (e) {
        this.#afterwards.length = waiting;
        this.#db.run("ROLLBACK TO heard");
        failed(who, e);
      }
      this.#db.run("RELEASE heard");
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
    const row = this.#row<{ state: string; data: string }>(
      "SELECT state, data FROM things WHERE machine = ? AND id = ?",
      machine,
      id,
    );
    return row && { machine, id, state: row.state, data: JSON.parse(row.data) as Kinds[K] };
  }

  /** One that is known to be there. */
  the<K extends Kind>(machine: K, id: string): Thing<K> {
    const thing = this.get(machine, id);
    if (thing === null) throw new Error(`no ${machine} ${id}`);
    return thing;
  }

  all<K extends Kind>(machine: K, ...states: string[]): Thing<K>[] {
    const where = states.length ? ` AND state IN (${states.map(() => "?").join()})` : "";
    return this.#rows<{ id: string; state: string; data: string }>(
      `SELECT id, state, data FROM things WHERE machine = ?${where} ORDER BY id`,
      machine,
      ...states,
    ).map((r) => ({
      machine,
      id: r.id,
      state: r.state,
      data: JSON.parse(r.data) as Kinds[K],
    }));
  }

  create<K extends Kind>(machine: K, id: string, data: Kinds[K]): Thing<K> {
    const state = initial(machine);
    const thing: Thing<K> = { machine, id, state, data: structuredClone(data) };
    this.tx(() => {
      this.#run("INSERT INTO things VALUES (?, ?, ?, ?)", machine, id, state, JSON.stringify(data));
      this.#say({ thing: copy(thing), event: CREATED, from: "", effects: [] });
    });
    return thing;
  }

  /** Stores a thing's data; its state changes only through `move`. */
  save<K extends Kind>(thing: Thing<K>): void {
    this.#run(
      "UPDATE things SET data = ? WHERE machine = ? AND id = ?",
      JSON.stringify(thing.data),
      thing.machine,
      thing.id,
    );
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
    this.tx(() => {
      thing.state = next.state;
      Object.assign(thing.data, changes);
      this.#run(
        "UPDATE things SET state = ?, data = ? WHERE machine = ? AND id = ?",
        thing.state,
        JSON.stringify(thing.data),
        thing.machine,
        thing.id,
      );
      if (before !== thing.state) this.record(thing.machine, thing.id, event, before, thing.state);
      this.#say({ thing: copy(thing), event, from: before, effects: next.effects });
    });
    return next.effects;
  }

  record(machine: string, id: string, event: string, before: string, after: string): void {
    const at = iso(this.now());
    this.tx(() => {
      const { seq } = this.#row<{ seq: number }>(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM history WHERE machine = ? AND id = ?",
        machine,
        id,
      )!;
      this.#run(
        "INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, ?)",
        machine,
        id,
        seq,
        event,
        before,
        after,
        at,
      );
      this.report("transition", { machine, id, seq, event, from: before, to: after, at });
    });
  }

  history(machine: string, id: string): [event: string, to: string][] {
    return this.#rows<{ event: string; toState: string }>(
      "SELECT event, toState FROM history WHERE machine = ? AND id = ? ORDER BY seq",
      machine,
      id,
    ).map((r) => [r.event, r.toState]);
  }

  // The figures a strategy keeps the history of.

  addPoint(strategy: string, field: string, value: number): boolean {
    const [last] = this.points(strategy, field, "", 1);
    if (last?.[1] === value) return false;
    const now = this.now();
    this.#run(
      "INSERT OR REPLACE INTO points VALUES (?, ?, ?, ?)",
      strategy,
      field,
      iso(now),
      value,
    );
    const before = iso(plus(now, -KEPT_DAYS * 86_400));
    this.#run(
      "DELETE FROM points WHERE strategy = ? AND field = ? AND at < ?",
      strategy,
      field,
      before,
    );
    return true;
  }

  dropPoints(strategy: string): void {
    this.#run("DELETE FROM points WHERE strategy = ?", strategy);
  }

  /** The newest since then, at most so many, the oldest first. */
  points(strategy: string, field: string, since: string, most: number): [string, number][] {
    return this.#rows<{ at: string; value: number }>(
      "SELECT at, value FROM points WHERE strategy = ? AND field = ? AND at >= ? ORDER BY at DESC LIMIT ?",
      strategy,
      field,
      since,
      most,
    )
      .map((r): [string, number] => [r.at, r.value])
      .reverse();
  }

  next(name: string): number {
    return this.#row<{ value: number }>(
      "INSERT INTO counters VALUES (?, 1001) ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value",
      name,
    )!.value;
  }

  // What the frontend is told.

  report<U extends Upload["kind"]>(kind: U, data: Extract<Upload, { kind: U }>["data"]): void {
    const id = "id" in data ? data.id : "";
    this.tx(() => {
      if (REPLACED.has(kind))
        this.#run("DELETE FROM outbox WHERE kind = ? AND id = ? AND state = 'buffered'", kind, id);
      this.#run(
        "INSERT INTO outbox (state, kind, id, data) VALUES (?, ?, ?, ?)",
        initial("upload"),
        kind,
        id,
        JSON.stringify(data),
      );
    });
    this.reported();
  }

  /** Moves every report the event concerns; one that is stored at the frontend goes. */
  uploads(event: string): void {
    for (const { state } of this.#rows<{ state: string }>("SELECT DISTINCT state FROM outbox")) {
      const next = this.step("upload", state, event);
      if (next === null) continue;
      if (next.effects.includes("deleteLocalCopy"))
        this.#run("DELETE FROM outbox WHERE state = ?", state);
      else this.#run("UPDATE outbox SET state = ? WHERE state = ?", next.state, state);
    }
  }

  /** The oldest reports, at most this many and this large, now on their way. */
  takeUploads(count: number, size: number): Upload[] {
    return this.tx(() => {
      const out: Upload[] = [];
      const next = this.step("upload", "buffered", "LINK_UP")!;
      let left = size;
      for (const r of this.#rows<{ rev: number; kind: string; data: string }>(
        "SELECT rev, kind, data FROM outbox WHERE state = 'buffered' ORDER BY rev LIMIT ?",
        count,
      )) {
        left -= r.data.length;
        if (left < 0 && out.length) break;
        out.push({ rev: r.rev, kind: r.kind, data: JSON.parse(r.data) as unknown } as Upload);
        this.#run("UPDATE outbox SET state = ? WHERE rev = ?", next.state, r.rev);
      }
      return out;
    });
  }

  waitingUploads(): number {
    return this.#row<{ n: number }>("SELECT COUNT(*) AS n FROM outbox")!.n;
  }

  // Submitted packages, which never change.

  addPackage(p: Package): boolean {
    return (
      this.#run(
        "INSERT OR IGNORE INTO packages VALUES (?, ?, ?, ?)",
        p.seq,
        p.id,
        p.package,
        JSON.stringify(p),
      ) > 0
    );
  }

  package(id: string): Package | null {
    const row = this.#row<{ data: string }>("SELECT data FROM packages WHERE id = ?", id);
    return row && (JSON.parse(row.data) as Package);
  }

  /** Nothing of a draft is kept: its files, its state, what became of it. */
  forgetPackage(id: string): void {
    this.tx(() => {
      this.#run("DELETE FROM packages WHERE id = ?", id);
      this.#run("DELETE FROM history WHERE machine = 'packageVersion' AND id = ?", id);
      this.#run("DELETE FROM things WHERE machine = 'packageVersion' AND id = ?", id);
    });
  }

  versionsOf(name: string): string[] {
    return this.#rows<{ id: string }>(
      "SELECT id FROM packages WHERE package = ? ORDER BY seq",
      name,
    ).map((r) => r.id);
  }

  /** Notes that this one was handed over and is no version, so that it is not asked for again. */
  passPackage(seq: number, given: unknown): void {
    const row = [seq, `passed over ${seq}`, "", JSON.stringify(given)];
    this.#run("INSERT OR IGNORE INTO packages VALUES (?, ?, ?, ?)", ...row);
  }

  lastPackage(): number {
    return this.#row<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM packages")!.n;
  }
}
