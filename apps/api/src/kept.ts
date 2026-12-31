// What the engine keeps here, and only here: the methods by which it reads it back when it starts and
// brings over, once, what an engine before it kept on its own disk. Only the engine calls them.
import type { BeginAnswer, CoursePage, PointMinute, StoredThing } from "@sunshine/shared/records";
import { sql, type SQL } from "drizzle-orm";
import { dbOf, first, type Db } from "./db.ts";
import { iso, Refusal, type Env } from "./env.ts";
import { keepMinutes, soundMinute } from "./minutes.ts";
import {
  engineGeneration,
  engineThings,
  metrics,
  notices,
  pointMinutes,
  requests,
  transitions,
  versions,
} from "./schema.ts";

/** Of a figure, every point is kept for a week; of what is older, one an hour (`metrics`). */
const WEEK = 7 * 86_400_000;
/** About this many characters of things go into one page. */
const PAGE_CHARACTERS = 500_000;
/** No more than this many things in one page, nor points in one answer. */
const MOST = 500;
/** Where a course goes on before the week: one an hour. */
const HOURS = "h:";
/** Minutes of points read first for a page of a course; twice as many each time after. */
const FIRST_MINUTES = 16;
/** About the most characters of points opened for a page: a value may be 8 KB, and the free plan
 * gives a call 10 ms. */
const PAGE_CHARACTERS_OF_POINTS = 400_000;

/** An engine starts: from now on only its calls are taken, and it is told what it needs before it
 * reads back what it kept. */
export async function begin(env: Env): Promise<BeginAnswer> {
  const db = dbOf(env);
  const [turned, order, notice, version, history, handed] = await db.batch([
    db.all<{ generation: number; importedAt: string | null }>(
      sql`UPDATE ${engineGeneration} SET generation = generation + 1 WHERE id = 'engine'
          RETURNING generation, importedAt`,
    ),
    db.all<{ n: number }>(
      sql`SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) n FROM ${engineThings} WHERE machine = 'order'`,
    ),
    db.all<{ n: number }>(
      sql`SELECT COALESCE(MAX(CAST(substr(id, 2) AS INTEGER)), 0) n FROM ${notices}
          WHERE id GLOB 'n[0-9]*'`,
    ),
    // The last version the engine took in: those after it it is handed again.
    db.all<{ n: number }>(
      sql`SELECT COALESCE(MAX(v.seq), 0) n FROM ${versions} v JOIN ${engineThings} t
          ON t.machine = 'packageVersion' AND t.id = v.id`,
    ),
    db.all<{ id: string; event: string; to: string }>(
      sql`SELECT id, event, toState "to" FROM ${transitions} WHERE machine = 'packageVersion'
          ORDER BY id, seq`,
    ),
    // A signature an engine before was handed and did not answer, its deadline passed or not: it
    // may have been sent. The new number is the one just given.
    db.all<{ request: string; assertion: string | null; sealed: string | null }>(
      sql`SELECT request, assertion, sealed FROM ${requests}
          WHERE kind = 'signOrder' AND state IN ('waiting', 'expired') AND handedTo IS NOT NULL
            AND handedTo < (SELECT generation FROM ${engineGeneration} WHERE id = 'engine')
          ORDER BY createdAt DESC LIMIT 50`,
    ),
  ]);
  const [one] = turned;
  if (one === undefined) throw new Error("engineGeneration has no row");
  return {
    generation: one.generation,
    imported: one.importedAt !== null,
    counters: { order: order[0]!.n, notice: notice[0]!.n, package: version[0]!.n },
    history,
    handed: handed.map((r) => ({
      request: JSON.parse(r.request) as unknown,
      assertion: r.assertion === null ? null : (JSON.parse(r.assertion) as unknown),
      sealed: null,
    })),
  };
}

/** What the engine kept, a page at a time, in the order of `machine/id`. The data is handed on as it
 * is stored, unread. */
export async function things(env: Env, after: string): Promise<string> {
  const [machine = "", id = ""] = split(after);
  const rows = await dbOf(env).all<{
    machine: string;
    id: string;
    state: string;
    steps: number;
    data: string;
  }>(
    sql`SELECT machine, id, state, steps, data FROM ${engineThings}
        WHERE (machine, id) > (${machine}, ${id}) ORDER BY machine, id LIMIT ${MOST}`,
  );
  const out: string[] = [];
  let size = 0;
  let next = "";
  let full = false;
  for (const r of rows) {
    // One at least, however large.
    full = out.length > 0 && size + r.data.length > PAGE_CHARACTERS;
    if (full) break;
    const head = { machine: r.machine, id: r.id, state: r.state, steps: r.steps };
    out.push(`${JSON.stringify(head).slice(0, -1)},"data":${r.data}}`);
    size += r.data.length;
    next = `${r.machine}/${r.id}`;
  }
  if (rows.length < MOST && !full) next = "";
  return `{"things":[${out.join(",")}],"next":${JSON.stringify(next)}}`;
}

/** The package versions the engine took in, a few at a time, from the one after `after` on. */
export async function packages(env: Env, after: number): Promise<string> {
  const rows = await dbOf(env).all<{ seq: number; files: string } & Record<string, unknown>>(
    sql`SELECT v.seq, v.id, v.package, v.n, v.hash, v.author, v.base, v.note, v.createdAt, v.files
        FROM ${versions} v JOIN ${engineThings} t ON t.machine = 'packageVersion' AND t.id = v.id
        WHERE v.seq > ${after} ORDER BY v.seq LIMIT 20`,
  );
  const out: string[] = [];
  let size = 0;
  for (const { files, ...rest } of rows) {
    // One at least, however large.
    if (out.length > 0 && size + files.length > PAGE_CHARACTERS) break;
    out.push(`${JSON.stringify(rest).slice(0, -1)},"files":${files}}`);
    size += files.length;
  }
  return `[${out.join(",")}]`;
}

/** A page of a figure's course from `since`, the newest first: whole minutes of the last week, each
 * point once, as many as hold `most` points or about as many characters as the Worker can open in its
 * time, at least one; then one an hour before the week. `before` is the `next` of the page before:
 * `m:` and a minute, or `h:` and a time; empty for the first. */
export async function points(
  env: Env,
  strategy: string,
  name: string,
  since: string,
  before: string,
  most: number,
): Promise<CoursePage> {
  const week = new Date(Date.now() - WEEK).toISOString();
  const answered = Math.max(1, Math.min(most, MOST));
  const db = dbOf(env);
  let found: [string, unknown][] = [];
  // Before the week, one an hour, after the last minute given and before the oldest.
  let hoursBefore = before.startsWith(HOURS) ? before.slice(HOURS.length) : week;
  if (!before.startsWith(HOURS)) {
    const upTo = before.startsWith("m:") ? before.slice(2) : null;
    const minutes = await minutesPage(db, strategy, name, since, upTo, answered);
    if (!minutes.ended) return { points: minutes.points, next: `m:${minutes.oldest}` };
    found = minutes.points;
    const oldestStart = minutes.oldest === null ? week : `${minutes.oldest}:00.000Z`;
    hoursBefore = oldestStart < week ? oldestStart : week;
  }
  const wanted = answered - found.length;
  if (since >= hoursBefore) return { points: found, next: null };
  if (wanted <= 0) {
    const left: unknown[] = await db.all(
      sql`SELECT 1 FROM ${metrics} WHERE strategy = ${strategy} AND name = ${name}
          AND at >= ${since} AND at < ${hoursBefore} LIMIT 1`,
    );
    return { points: found, next: left.length > 0 ? `${HOURS}${hoursBefore}` : null };
  }
  const hourly: { at: string; value: number }[] = await db.all(
    sql`SELECT at, value FROM ${metrics} WHERE strategy = ${strategy} AND name = ${name}
        AND at >= ${since} AND at < ${hoursBefore}
        ORDER BY at DESC LIMIT ${wanted}`,
  );
  const hourlyPoints = hourly.map((r): [string, unknown] => [r.at, r.value]);
  const more = hourly.length === wanted;
  const next = more ? `${HOURS}${hourly.at(-1)!.at}` : null;
  return { points: [...found, ...hourlyPoints], next };
}

/** Whole minutes older than `upTo`, the newest first: first how many points each holds and how
 * large it is, a few minutes at a time and more each time, no more than the points still wanted; then
 * only those that fill the page are opened. D1 counts every row read, and a minute may hold one point
 * or sixty of 8 KB. `ended`: no minute is left before the oldest given. */
async function minutesPage(
  db: Db,
  strategy: string,
  name: string,
  since: string,
  upTo: string | null,
  answered: number,
): Promise<{ points: [string, unknown][]; oldest: string | null; ended: boolean }> {
  const fromMinute = since.slice(0, 16);
  const chosen: string[] = [];
  let held = 0;
  let size = 0;
  let ended = false;
  let older: string | null = upTo;
  for (let take = FIRST_MINUTES; held < answered && size < PAGE_CHARACTERS_OF_POINTS;) {
    const newer: SQL = older === null ? sql`true` : sql`minute < ${older}`;
    const sizes: { minute: string; n: number; size: number }[] = await db.all(
      sql`SELECT minute, json_array_length(points) n, length(points) size FROM ${pointMinutes}
          WHERE strategy = ${strategy} AND name = ${name} AND minute >= ${fromMinute} AND ${newer}
          ORDER BY minute DESC LIMIT ${take}`,
    );
    for (const m of sizes) {
      if (held >= answered || size >= PAGE_CHARACTERS_OF_POINTS) break;
      chosen.push(m.minute);
      held += m.n;
      size += m.size;
    }
    // Fewer than asked for: there are no more; all of them given, the minutes are over.
    if (sizes.length < take) {
      ended = sizes.length === 0 || chosen.at(-1) === sizes.at(-1)!.minute;
      break;
    }
    older = sizes.at(-1)!.minute;
    const wanted = answered - held + 1;
    take = Math.min(take * 2, wanted, MOST);
  }
  if (chosen.length === 0) return { points: [], oldest: upTo, ended: true };
  const oldest = chosen.at(-1)!;
  // Stopped where the page was full: whether a minute is left before it.
  if (!ended) {
    const left: unknown[] = await db.all(
      sql`SELECT 1 FROM ${pointMinutes} WHERE strategy = ${strategy} AND name = ${name}
          AND minute >= ${fromMinute} AND minute < ${oldest} LIMIT 1`,
    );
    ended = left.length === 0;
  }
  const newest = chosen[0]!;
  const minutes: { points: string }[] = await db.all(
    sql`SELECT points FROM ${pointMinutes}
        WHERE strategy = ${strategy} AND name = ${name} AND minute >= ${oldest} AND minute <= ${newest}
        ORDER BY minute DESC`,
  );
  const found: [string, unknown][] = [];
  for (const m of minutes) {
    const said = JSON.parse(m.points) as [string, unknown][];
    const inWindow = said.filter(([at]) => at >= since);
    found.push(...inWindow.reverse());
  }
  return { points: found, oldest, ended };
}

/** What an engine before brings over from its own disk, a part at a time: what it kept, how its
 * things went and the last week of its figures. Only while nothing was brought over yet, and only
 * from the engine that may call. */
export interface Brought {
  generation: number;
  things?: StoredThing[];
  transitions?: {
    machine: string;
    id: string;
    seq: number;
    event: string;
    from: string;
    to: string;
    at: string;
  }[];
  minutes?: PointMinute[];
}
export async function bring(env: Env, text: string): Promise<void> {
  const given = parse(text);
  const db = dbOf(env);
  await open(db, given.generation);
  const list = (of: unknown[] | undefined) => JSON.stringify(of ?? []);
  const minutes = (given.minutes ?? []).filter((m) => soundMinute(m));
  const f = (path: string) => sql.raw(`j.value ->> '$.${path}'`);
  await db.batch([
    db.run(
      sql`INSERT INTO ${engineThings}
          SELECT ${f("machine")}, ${f("id")}, ${f("state")}, j.value -> '$.data', 0,
            COALESCE(${f("steps")}, 0)
          FROM json_each(${list(given.things)}) j WHERE true
          ON CONFLICT DO UPDATE SET state = excluded.state, data = excluded.data, rev = 0,
            steps = excluded.steps
          WHERE excluded.state != state OR excluded.data != data OR excluded.steps != steps`,
    ),
    db.run(
      sql`INSERT OR IGNORE INTO ${transitions}
          SELECT ${f("machine")}, ${f("id")}, ${f("seq")}, ${f("event")}, ${f("from")}, ${f("to")}, ${f("at")}
          FROM json_each(${list(given.transitions)}) j`,
    ),
    db.run(
      // As the engine's own minutes are kept; a minute that is not sound is left out.
      keepMinutes(
        sql`SELECT ${f("strategy")}, ${f("name")}, ${f("minute")}, j.value -> '$.points'
          FROM json_each(${list(minutes)}) j WHERE true`,
      ),
    ),
  ]);
}

/** What was brought over is all there: from now on it is not brought again. */
export async function brought(env: Env, text: string): Promise<void> {
  const given = parse(text);
  const db = dbOf(env);
  await open(db, given.generation);
  await db.run(
    sql`UPDATE ${engineGeneration} SET importedAt = ${iso()} WHERE id = 'engine' AND importedAt IS NULL`,
  );
}

function parse(text: string): Brought {
  let given: unknown;
  try {
    given = JSON.parse(text);
  } catch {
    throw new Refusal(400, "not JSON");
  }
  const { generation } = Object(given) as { generation?: unknown };
  if (!Number.isSafeInteger(generation)) throw new Refusal(400, "no generation");
  return given as Brought;
}

/** Raises unless the caller is the engine that may call and nothing was brought over yet. */
async function open(db: Db, generation: number): Promise<void> {
  const row = await first<{ generation: number; importedAt: string | null }>(
    db,
    sql`SELECT generation, importedAt FROM ${engineGeneration} WHERE id = 'engine'`,
  );
  if (row?.generation !== generation) throw new Refusal(409, "another engine took over");
  if (row.importedAt !== null) throw new Refusal(409, "it was brought over already");
}

const split = (key: string): [string, string] | [] => {
  const at = key.indexOf("/");
  return at < 0 ? [] : [key.slice(0, at), key.slice(at + 1)];
};
