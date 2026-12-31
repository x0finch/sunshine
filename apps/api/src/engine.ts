import type { SyncAnswer, SyncBody, Upload } from "@sunshine/shared/records";
import { and, eq, gt, sql, type SQL } from "drizzle-orm";
import { dbOf, first as firstOf, type Statement } from "./db.ts";
import { iso, Refusal, type Env } from "./env.ts";
import { finish } from "./requests.ts";
import { initial } from "@sunshine/shared/machine";
import {
  engineLink,
  lockedKeys,
  logs,
  metrics,
  notices,
  records,
  requests,
  transitions,
  versions,
} from "./schema.ts";
import { BEAT_MS, move, ON_LINE, sweep } from "./state.ts";
import { anyDue, tell } from "./tell.ts";

export const MAX_SYNC_BYTES = 1_000_000;
/** What of each kind of upload is stored where nothing may be missing. */
const NEEDS: Record<string, string[]> = {
  ...{ order: [], strategy: [], engine: [], key: [], version: ["id"] },
  ...{ notice: ["id", "topic", "asks", "at"], answer: ["id", "ok", "text"] },
  transition: ["machine", "id", "seq", "event", "from", "to", "at"],
  metric: ["strategy", "name", "at", "value"],
  log: ["strategy", "version", "at", "level", "text"],
};
/** Whether an upload can be stored. One that cannot would fail all that came with it, and with them
 * the answer, which may carry the emergency stop to the engine. */
function sound(upload: unknown): upload is Upload {
  const { kind, rev, data } = Object(upload) as { kind?: unknown; rev?: unknown; data?: unknown };
  const needs = typeof kind === "string" ? NEEDS[kind] : undefined;
  if (needs === undefined || !Number.isInteger(rev)) return false;
  if (typeof data !== "object" || data === null) return false;
  return needs.every((field) => (data as Record<string, unknown>)[field] != null);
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
  const db = dbOf(env);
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
    if (of("log"))
      statements.push(
        db.run(
          sql`INSERT OR IGNORE INTO ${logs}
            SELECT j.value ->> '$.rev', ${f("strategy")}, ${f("version")}, ${f("at")}, ${f("level")}, ${f("text")}
            ${each(sql`= 'log'`)}`,
        ),
      );
    const [first, ...rest] = statements;
    if (first) await db.batch([first, ...rest]);
    for (const u of uploads)
      if (u.kind === "answer") await finish(env, u.data.id, u.data.ok, u.data.text);
  }
  const link = await firstOf<{ state: string; linked: number; lastSeen: string }>(
    db,
    sql`SELECT state, lastSeen, ${ON_LINE} linked FROM ${engineLink} WHERE id = 'engine'`,
  );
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
      .select({ request: requests.request, assertion: requests.assertion, sealed: requests.sealed })
      .from(requests)
      .where(and(eq(requests.state, "waiting"), gt(requests.deadline, iso())))
      .orderBy(sql`${requests.kind} = 'stop' DESC`, requests.createdAt)
      .limit(5),
    db.all<Omit<SyncAnswer["packages"][number], "files"> & { files: string }>(
      sql`SELECT seq, id, package, n, hash, author, base, note, createdAt, files FROM (
            SELECT *, SUM(length(files)) OVER (ORDER BY seq) - length(files) before
            FROM (SELECT * FROM ${versions} WHERE seq > ${body.after} ORDER BY seq LIMIT 5))
          WHERE before < ${PACKAGE_CHARACTERS}`,
    ),
    anyDue(db),
  ]);
  if (due.length) later(tell(env));
  const read = (v: string | null | undefined): unknown => (v == null ? null : JSON.parse(v));
  return {
    now: iso(),
    requests: asked.map((r) => ({
      request: read(r.request),
      assertion: read(r.assertion),
      sealed: read(r.sealed),
    })),
    packages: packages.map((p) => ({ ...p, files: read(p.files) })) as SyncAnswer["packages"],
  };
}
