import type { SyncAnswer, SyncBody, Upload } from "@sunshine/shared/records";
import { and, eq, gt, sql, type SQL } from "drizzle-orm";
import { dbOf, first as firstOf, type Db, type Statement } from "./db.ts";
import { iso, Refusal, type Env } from "./env.ts";
import { finish } from "./requests.ts";
import { initial } from "@sunshine/shared/machine";
import {
  engineGeneration,
  engineLink,
  engineThings,
  lockedKeys,
  logs,
  metrics,
  runs,
  notices,
  pointMinutes,
  records,
  requests,
  transitions,
  versions,
} from "./schema.ts";
import { BEAT_MS, move, ON_LINE, sweep } from "./state.ts";
import { keepMinutes, soundMinute } from "./minutes.ts";
import { anyDue, tell } from "./tell.ts";

export const MAX_SYNC_BYTES = 1_000_000;
/** What of each kind of upload is stored where nothing may be missing. */
const NEEDS: Record<string, string[]> = {
  ...{ order: [], strategy: [], engine: [], key: [], version: ["id"] },
  ...{ notice: ["id", "topic", "asks", "at"], answer: ["id", "ok", "text"] },
  transition: ["machine", "id", "seq", "event", "from", "to", "at"],
  metric: ["strategy", "name", "at", "value"],
  points: ["strategy", "name", "minute", "points"],
  log: ["strategy", "version", "at", "level", "text"],
  run: ["strategy", "version", "title", "at", "took", "end", "last", "steps", "left"],
  thing: ["id", "state"],
  dropPoints: ["strategy"],
};
/** Whether an upload can be stored. One that cannot would fail all that came with it, and with them
 * the answer, which may carry the emergency stop to the engine. */
function sound(upload: unknown): upload is Upload {
  const { kind, rev, data } = Object(upload) as { kind?: unknown; rev?: unknown; data?: unknown };
  const needs = typeof kind === "string" ? NEEDS[kind] : undefined;
  if (needs === undefined || !Number.isInteger(rev)) return false;
  if (typeof data !== "object" || data === null) return false;
  const given = data as Record<string, unknown>;
  // A thing that is not gone is stored with what it holds.
  if (kind === "thing" && given.gone !== true && given.data == null) return false;
  if (kind === "points" && !soundMinute(given)) return false;
  return needs.every((field) => given[field] != null);
}
/** No further package goes into an answer that already holds this much; the next call brings it. */
const PACKAGE_CHARACTERS = 100_000;
/** The state of a draft of which nothing is kept. */
const FORGOTTEN = "dropped";

/**
 * The engine's one call: what happened there, for what was asked here. Sent again after a lost
 * answer it stores nothing twice: a record gives way only to a later one, the rest are keyed.
 * The owner is told of it `later`, so the engine never waits for Telegram.
 */
export async function sync(
  env: Env,
  text: string,
  later: (work: Promise<unknown>) => void,
): Promise<SyncAnswer> {
  if (text.length > MAX_SYNC_BYTES) throw new Refusal(413, "sync body too large");
  let body: SyncBody;
  try {
    body = JSON.parse(text) as SyncBody;
  } catch {
    throw new Refusal(400, "not JSON");
  }
  if (!Array.isArray(body.uploads) || !Number.isInteger(body.after))
    throw new Refusal(400, "not a sync body");
  if (body.generation !== undefined && !Number.isSafeInteger(body.generation))
    throw new Refusal(400, "not a number");
  const db = dbOf(env);
  // An engine of before numbers says none, and is heard while no engine that has one has started.
  const generation = body.generation ?? 0;
  const uploads = body.uploads.filter(sound);
  const left = body.uploads.length - uploads.length;
  if (left) console.error(`sync: ${left} uploads cannot be stored and are left out`);
  if (uploads.length) {
    // SQLite takes the list apart, so a large batch costs the Worker little CPU.
    const list = JSON.stringify(uploads);
    const each = (kinds: SQL) => sql`FROM json_each(${list}) j WHERE j.value ->> '$.kind' ${kinds}`;
    const f = (path: string) => sql.raw(`j.value ->> '$.data.${path}'`);
    const KEPT = sql`IN ('order', 'strategy', 'engine', 'key')`;
    // A version in the state it is in says what it came to with every call of a strategy that trades:
    // its state, which has an index, is written only when it is another.
    const SAID = sql`blocked = u.blocked, dropped = u.dropped, result = u.result,
      display = COALESCE(u.display, versions.display), release = u.release,
      draftOf = u.draftOf, draftNth = u.draftNth, rev = u.rev`;
    const said = () => sql`FROM (SELECT ${f("id")} id, ${f("state")} state, ${f("blocked")} blocked,
        j.value -> '$.data.dropped' dropped, ${f("result")} result, ${f("display")} display,
        ${f("release")} release, ${f("draft.of")} draftOf, ${f("draft.nth")} draftNth,
        MAX(j.value ->> '$.rev') rev ${each(sql`= 'version'`)} GROUP BY 1) u
      WHERE versions.id = u.id AND u.rev > versions.rev`;
    // Only what there is something of: a call says one or two kinds of thing, and each statement is a
    // question the free plan counts.
    const present = new Set<string>(uploads.map((u) => u.kind));
    const of = (...kinds: string[]): boolean => kinds.some((kind) => present.has(kind));
    const statements: Statement[] = [];
    if (of("order", "strategy", "engine", "key"))
      statements.push(
        // What says only what it has anew, its state and place being what they were: D1 counts a row for
        // the record and one more for each index over a column that is written, changed or not, and a
        // strategy says its state every minute. What this took is not written again by the next.
        db.run(
          sql`UPDATE ${records} SET rev = u.rev, data = u.data
            FROM (SELECT j.value ->> '$.kind' kind, COALESCE(${f("id")}, 'engine') id,
                    ${f("strategy")} strategy, ${f("state")} state,
                    COALESCE(${f("createdAt")}, ${f("at")}) at, j.value -> '$.data' data,
                    MAX(j.value ->> '$.rev') rev ${each(KEPT)} GROUP BY 1, 2) u
            WHERE records.kind = u.kind AND records.id = u.id AND u.rev > records.rev
              AND records.strategy IS u.strategy AND records.state IS u.state AND records.at IS u.at`,
        ),
        db.run(
          sql`INSERT INTO ${records}
            SELECT j.value ->> '$.kind', COALESCE(${f("id")}, 'engine'), j.value ->> '$.rev',
              ${f("strategy")}, ${f("state")}, COALESCE(${f("createdAt")}, ${f("at")}), j.value -> '$.data'
            ${each(KEPT)}
            ON CONFLICT DO UPDATE SET rev = excluded.rev, strategy = excluded.strategy,
              state = excluded.state, at = excluded.at, data = excluded.data
            WHERE excluded.rev > records.rev`,
        ),
      );
    if (of("version"))
      statements.push(
        db.run(sql`UPDATE ${versions} SET ${SAID} ${said()} AND versions.state = u.state`),
        db.run(sql`UPDATE ${versions} SET state = u.state, ${SAID} ${said()}`),
      );
    if (of("notice"))
      statements.push(
        // An older engine says the state of a message, for it has sent it itself.
        db.run(
          sql`INSERT INTO ${notices} (id, topic, asks, text, message, about, state, at, due)
            SELECT ${f("id")}, ${f("topic")}, ${f("asks")}, COALESCE(${f("text")}, ''),
              j.value -> '$.data.message', ${f("about")},
              CASE WHEN ${f("state")} IS NULL THEN ${initial("notice")} ELSE 'sent' END, ${f("at")}, ${iso()}
            ${each(sql`= 'notice'`)} ORDER BY j.value ->> '$.rev' ON CONFLICT DO NOTHING`,
        ),
      );
    if (of("key"))
      statements.push(
        // A locked key outlives its entry in the library by nothing.
        db.run(
          sql`DELETE FROM ${lockedKeys} WHERE id IN
              (SELECT ${f("id")} ${each(sql`= 'key'`)} AND ${f("state")} IN ('refused', 'removed'))`,
        ),
      );
    if (of("transition"))
      statements.push(
        db.run(
          sql`INSERT OR IGNORE INTO ${transitions}
            SELECT ${f("machine")}, ${f("id")}, ${f("seq")}, ${f("event")}, ${f("from")}, ${f("to")}, ${f("at")}
            ${each(sql`= 'transition'`)}`,
        ),
      );
    if (of("version"))
      statements.push(
        // Of a draft the engine forgot nothing is kept here either: it comes after what was said of it.
        db.run(
          sql`DELETE FROM ${transitions} WHERE machine = 'packageVersion'
              AND id IN (SELECT id FROM ${versions} WHERE state = ${FORGOTTEN})`,
        ),
        db.delete(versions).where(eq(versions.state, FORGOTTEN)),
      );
    if (of("points"))
      statements.push(
        // A figure whose course a strategy keeps, a minute to a row, for a week (`prune`).
        db.run(
          keepMinutes(
            sql`SELECT ${f("strategy")}, ${f("name")}, ${f("minute")}, j.value -> '$.data.points'
              ${each(sql`= 'points'`)} ORDER BY j.value ->> '$.rev'`,
          ),
        ),
      );
    if (of("metric"))
      statements.push(
        // One point an hour, its last: a strategy says a figure at every tick, and a chart reads months.
        db.run(
          sql`INSERT INTO ${metrics}
            SELECT ${f("strategy")}, ${f("name")}, strftime('%Y-%m-%dT%H:00:00.000Z', ${f("at")}), ${f("value")}
            ${each(sql`= 'metric'`)} ORDER BY j.value ->> '$.rev'
            ON CONFLICT DO UPDATE SET value = excluded.value WHERE excluded.value != value`,
        ),
      );
    if (of("thing"))
      statements.push(
        // What the engine keeps, the latest of each thing this call says: only what is another than
        // it was is written.
        db.run(
          sql`INSERT INTO ${engineThings}
            SELECT substr(id, 1, instr(id, '/') - 1), substr(id, instr(id, '/') + 1), state, data, rev,
              steps
            FROM (${latestThings(each)}) WHERE gone IS NOT 1
            ON CONFLICT DO UPDATE SET state = excluded.state, data = excluded.data, rev = excluded.rev,
              steps = excluded.steps
            WHERE excluded.rev > engineThings.rev
              AND (excluded.state != engineThings.state OR excluded.data != engineThings.data
                OR excluded.steps != engineThings.steps)`,
        ),
      );
    // Only where one is gone: by its key, so that nothing else is read.
    if (uploads.some((u) => u.kind === "thing" && u.data.gone === true))
      statements.push(
        db.run(
          sql`DELETE FROM ${engineThings} WHERE (machine, id) IN
              (SELECT substr(id, 1, instr(id, '/') - 1), substr(id, instr(id, '/') + 1)
               FROM (${latestThings(each)}) WHERE gone IS 1)`,
        ),
      );
    if (of("dropPoints"))
      statements.push(
        db.run(
          sql`DELETE FROM ${pointMinutes} WHERE strategy IN
              (SELECT ${f("strategy")} ${each(sql`= 'dropPoints'`)})`,
        ),
      );
    if (of("log"))
      statements.push(
        db.run(
          sql`INSERT OR IGNORE INTO ${logs}
            SELECT j.value ->> '$.rev', ${f("strategy")}, ${f("version")}, ${f("at")}, ${f("level")}, ${f("text")}
            ${each(sql`= 'log'`)}`,
        ),
      );
    if (of("run"))
      statements.push(
        // Each call into a strategy, a row to it, for thirty days (`prune`).
        db.run(
          sql`INSERT OR IGNORE INTO ${runs}
            SELECT j.value ->> '$.rev', ${f("strategy")}, ${f("version")}, ${f("title")}, ${f("at")},
              ${f("took")}, ${f("end")}, ${f("last")}, j.value -> '$.data.steps', ${f("left")}
            ${each(sql`= 'run'`)}`,
        ),
      );
    // Written only by the engine that may call, in the same transaction that stores it all: one that
    // started meanwhile has none of it written over what it read (`guard`).
    try {
      await db.batch([guard(db, generation), ...statements]);
    } catch (e) {
      await theOne(db, generation);
      throw e;
    }
    for (const u of uploads)
      if (u.kind === "answer") await finish(env, u.data.id, u.data.ok, u.data.text);
  }
  const link = await firstOf<{ state: string; linked: number; lastSeen: string; one: number }>(
    db,
    sql`SELECT state, lastSeen, ${ON_LINE} linked,
          (SELECT generation FROM ${engineGeneration} WHERE id = 'engine') one
        FROM ${engineLink} WHERE id = 'engine'`,
  );
  if ((link?.one ?? 0) !== generation) throw new Refusal(409, "another engine took over");
  // On its line the engine shows that it is there without this, and calls seldom. Without one it
  // calls every second or two: D1 counts every row written, so this is noted every ten seconds, and
  // what has a time is looked at as often as it calls.
  if (!link?.linked) {
    if ((link?.lastSeen ?? "") < iso(Date.now() - BEAT_MS / 3))
      await db.update(engineLink).set({ lastSeen: iso() }).where(eq(engineLink.id, "engine"));
    await sweep(db);
  }
  if (link?.state === "offline") await move(db, "engineLink", "engine", "HEARTBEAT");
  // A few requests at a time, for each answer is stored with several questions of its own. A stop
  // goes before whatever else waits.
  const [asked, packages, due] = await db.batch([
    db
      .select({
        id: requests.id,
        request: requests.request,
        assertion: requests.assertion,
        sealed: requests.sealed,
        handedTo: requests.handedTo,
      })
      .from(requests)
      .where(and(eq(requests.state, "waiting"), gt(requests.deadline, iso())))
      .orderBy(sql`${requests.kind} = 'stop' DESC`, requests.createdAt)
      .limit(5),
    packagesAfter(db, sql`seq > ${body.after}`),
    anyDue(db),
  ]);
  // Written down before the engine has them: one that starts after it knows that this one may have
  // acted on them. Only while this engine is the one, and never over one that started after it.
  const mine = asked.filter((r) => r.handedTo === null || r.handedTo <= generation);
  const handed = mine.filter((r) => r.handedTo !== generation).map((r) => r.id);
  if (handed.length) {
    const marked = await db.all<{ id: string }>(
      sql`UPDATE ${requests} SET handedTo = ${generation}
          WHERE id IN (SELECT value FROM json_each(${JSON.stringify(handed)}))
            AND (handedTo IS NULL OR handedTo < ${generation})
            AND (SELECT generation FROM ${engineGeneration} WHERE id = 'engine') = ${generation}
          RETURNING id`,
    );
    if (marked.length < handed.length) throw new Refusal(409, "another engine took over");
  }
  if (due.length) later(tell(env));
  return {
    now: iso(),
    requests: mine.map((r) => ({
      request: read(r.request),
      assertion: read(r.assertion),
      sealed: read(r.sealed),
      before: r.handedTo !== null && r.handedTo < generation,
    })),
    packages: packages.map((p) => ({ ...p, files: read(p.files) })) as SyncAnswer["packages"],
  };
}

const read = (v: string | null | undefined): unknown => (v == null ? null : JSON.parse(v));

/** The latest of each thing a call says, by its `machine/id`, and whether it is gone. */
const latestThings = (each: (kinds: SQL) => SQL): SQL =>
  sql`SELECT j.value ->> '$.data.id' id, j.value ->> '$.data.state' state,
        j.value -> '$.data.data' data, j.value ->> '$.data.gone' gone,
        COALESCE(j.value ->> '$.data.steps', 0) steps, MAX(j.value ->> '$.rev') rev
      ${each(sql`= 'thing'`)} GROUP BY 1`;

/** Package versions from where the engine is, a few at a time, and not more than so many characters
 * after the first. */
const packagesAfter = (db: Db, where: SQL) =>
  db.all<Omit<SyncAnswer["packages"][number], "files"> & { files: string }>(
    sql`SELECT seq, id, package, n, hash, author, base, note, createdAt, files FROM (
          SELECT *, SUM(length(files)) OVER (ORDER BY seq) - length(files) before
          FROM (SELECT * FROM ${versions} WHERE ${where} ORDER BY seq LIMIT 5))
        WHERE before < ${PACKAGE_CHARACTERS}`,
  );

/** Raises unless the caller's number is that of the engine that may call. */
async function theOne(db: Db, generation: number): Promise<void> {
  const row = await firstOf<{ generation: number }>(
    db,
    sql`SELECT generation FROM ${engineGeneration} WHERE id = 'engine'`,
  );
  if ((row?.generation ?? 0) !== generation) throw new Refusal(409, "another engine took over");
}

/** A statement that fails, and with it its whole batch, unless the caller's number is that of the
 * engine that may call: `json` raises on what is no JSON. */
const guard = (db: Db, generation: number) =>
  db.run(
    sql`SELECT CASE WHEN (SELECT generation FROM ${engineGeneration} WHERE id = 'engine') IS NOT ${generation}
          THEN json('another engine took over') END`,
  );
