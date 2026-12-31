// What the engine keeps here, and only here: the methods by which it reads it back when it starts and
// brings over, once, what an engine before it kept on its own disk. Only the engine calls them.
import type { BeginAnswer, PointMinute, StoredThing } from "@sunshine/shared/records";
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

/** The latest points of a figure from `since` and before `until`, at most so many, the newest first:
 * every point of the last week, and one an hour before it, from the minutes they were kept in. A page at a time; the next is asked for
 * with `until` the oldest of this one. */
export async function points(
  env: Env,
  strategy: string,
  name: string,
  since: string,
  until: string,
  most: number,
): Promise<[string, unknown][]> {
  const week = new Date(Date.now() - WEEK).toISOString();
  const answered = Math.max(1, Math.min(most, MOST));
  const db = dbOf(env);
  const fromMinute = since.slice(0, 16);
  const toMinute = until.slice(0, 16);
  // The newest minutes first, a few rows at a time and more each time, until they hold as many
  // points as are asked for: D1 counts every row read, and a minute may hold one point or sixty. The
  // minutes of `since` and `until` are read whole, and their points sorted out by time.
  // First how many points each minute holds and how large it is, a few minutes at a time and more
  // each time, no more than the points still wanted; then only the minutes that fill the page are read
  // whole and opened, as far as the Worker can open in its time.
  let held = 0;
  let size = 0;
  let oldest: string | null = null;
  let before: string | null = null;
  for (let take = FIRST_MINUTES; held < answered && size < PAGE_CHARACTERS_OF_POINTS;) {
    const newer: SQL = before === null ? sql`minute <= ${toMinute}` : sql`minute < ${before}`;
    const sizes: { minute: string; n: number; size: number }[] = await db.all(
      sql`SELECT minute, json_array_length(points) n, length(points) size FROM ${pointMinutes}
          WHERE strategy = ${strategy} AND name = ${name} AND minute >= ${fromMinute} AND ${newer}
          ORDER BY minute DESC LIMIT ${take}`,
    );
    for (const m of sizes) {
      if (held >= answered || size >= PAGE_CHARACTERS_OF_POINTS) break;
      held += m.n;
      size += m.size;
      oldest = m.minute;
    }
    if (sizes.length < take) break;
    before = sizes.at(-1)!.minute;
    const wanted = answered - held + 1;
    take = Math.min(take * 2, wanted, MOST);
  }
  const found: [string, unknown][] = [];
  if (oldest !== null) {
    const minutes: { points: string }[] = await db.all(
      sql`SELECT points FROM ${pointMinutes}
          WHERE strategy = ${strategy} AND name = ${name} AND minute >= ${oldest}
            AND minute <= ${toMinute}
          ORDER BY minute DESC`,
    );
    for (const m of minutes) {
      const said = JSON.parse(m.points) as [string, unknown][];
      const inWindow = said.filter(([at]) => at >= since && at < until);
      found.push(...inWindow.reverse());
    }
  }
  // Of what is older than a week, one an hour, only where the page is not full of minutes.
  const full = found.length >= answered || size >= PAGE_CHARACTERS_OF_POINTS;
  const hourly: { at: string; value: number }[] =
    full || since >= week
      ? []
      : await db.all(
          sql`SELECT at, value FROM ${metrics} WHERE strategy = ${strategy} AND name = ${name}
              AND at >= ${since} AND at < ${until} AND at < ${week}
              ORDER BY at DESC LIMIT ${answered}`,
        );
  const older = hourly.map((r): [string, unknown] => [r.at, r.value]);
  const newestFirst = [...found, ...older].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0));
  return newestFirst.slice(0, answered);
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
