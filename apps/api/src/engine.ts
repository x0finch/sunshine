import type { SyncAnswer, SyncBody } from "@sunshine/shared/records";
import { iso, Refusal, type Env } from "./env.ts";
import { finish } from "./requests.ts";
import { move, sweep } from "./state.ts";

export const MAX_SYNC_BYTES = 1_000_000;

/**
 * The engine's one call: what happened there, for what was asked here. Sent again after a lost
 * answer it stores nothing twice: a record gives way only to a later one, the rest are keyed.
 */
export async function sync(env: Env, text: string): Promise<SyncAnswer> {
  if (text.length > MAX_SYNC_BYTES) throw new Refusal(413, "sync body too large");
  let body: SyncBody;
  try {
    body = JSON.parse(text) as SyncBody;
  } catch {
    throw new Refusal(400, "not JSON");
  }
  if (!Array.isArray(body.uploads) || !Number.isInteger(body.after))
    throw new Refusal(400, "not a sync body");
  const db = env.DB;
  if (body.uploads.length) {
    // SQLite takes the list apart, so a large batch costs the Worker little CPU.
    const list = JSON.stringify(body.uploads);
    const from = "FROM json_each(?1) j WHERE j.value ->> '$.kind'";
    const f = (path: string) => `j.value ->> '$.data.${path}'`;
    await db.batch([
      db
        .prepare(
          `INSERT INTO records SELECT j.value ->> '$.kind', COALESCE(${f("id")}, 'engine'), j.value ->> '$.rev',
             ${f("strategy")}, ${f("state")}, COALESCE(${f("created_at")}, ${f("at")}), j.value -> '$.data'
           ${from} IN ('order', 'strategy', 'notice', 'engine', 'key')
           ON CONFLICT DO UPDATE SET rev = excluded.rev, strategy = excluded.strategy, state = excluded.state,
             at = excluded.at, data = excluded.data WHERE excluded.rev > records.rev`,
        )
        .bind(list),
      db
        .prepare(
          `UPDATE versions SET state = u.state, blocked = u.blocked, dropped = u.dropped, result = u.result, rev = u.rev
           FROM (SELECT ${f("id")} id, ${f("state")} state, ${f("blocked")} blocked, j.value -> '$.data.dropped' dropped,
                   ${f("result")} result, MAX(j.value ->> '$.rev') rev ${from} = 'version' GROUP BY 1) u
           WHERE versions.id = u.id AND u.rev > versions.rev`,
        )
        .bind(list),
      // A locked key outlives its entry in the library by nothing.
      db
        .prepare(
          `DELETE FROM locked_keys WHERE id IN (SELECT ${f("id")} ${from} = 'key' AND ${f("state")} IN ('refused', 'removed'))`,
        )
        .bind(list),
      db
        .prepare(
          `INSERT OR IGNORE INTO transitions SELECT ${f("machine")}, ${f("id")}, ${f("seq")}, ${f("event")}, ${f("from")}, ${f("to")}, ${f("at")}
           ${from} = 'transition'`,
        )
        .bind(list),
      // One point an hour, its last: a strategy says a figure at every tick, and a chart reads months.
      db
        .prepare(
          `INSERT INTO metrics SELECT ${f("strategy")}, ${f("name")}, strftime('%Y-%m-%dT%H:00:00.000Z', ${f("at")}), ${f("value")}
           ${from} = 'metric' ORDER BY j.value ->> '$.rev'
           ON CONFLICT DO UPDATE SET value = excluded.value`,
        )
        .bind(list),
      db
        .prepare(
          `INSERT OR IGNORE INTO logs SELECT j.value ->> '$.rev', ${f("strategy")}, ${f("version")}, ${f("at")}, ${f("level")}, ${f("text")} ${from} = 'log'`,
        )
        .bind(list),
    ]);
    for (const u of body.uploads)
      if (u.kind === "answer") await finish(env, u.data.id, u.data.ok, u.data.text);
  }
  await db.prepare("UPDATE engine_link SET last_seen = ? WHERE id = 'engine'").bind(iso()).run();
  if ((await db.prepare("SELECT state FROM engine_link").first<string>("state")) === "offline")
    await move(db, "engine_link", "engine", "HEARTBEAT");
  await sweep(db);
  const [requests, packages] = await db.batch<Record<string, string | null>>([
    db
      .prepare(
        "SELECT request, assertion, sealed FROM requests WHERE state = 'waiting' AND deadline > ? ORDER BY created_at LIMIT 20",
      )
      .bind(iso()),
    db
      .prepare(
        "SELECT seq, id, package, n, hash, author, base, note, created_at, files FROM versions WHERE seq > ? ORDER BY seq LIMIT 5",
      )
      .bind(body.after),
  ]);
  const read = (v: string | null | undefined): unknown => (v == null ? null : JSON.parse(v));
  return {
    now: iso(),
    requests: requests!.results.map((r) => ({
      request: read(r.request),
      assertion: read(r.assertion),
      sealed: read(r.sealed),
    })),
    packages: packages!.results.map((p) => ({
      ...p,
      files: read(p.files),
    })) as SyncAnswer["packages"],
  };
}
