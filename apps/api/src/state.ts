import { step, type MachineName } from "@sunshine/shared/machine";
import { iso } from "./env.ts";

const TABLE = {
  viewer: "users",
  agent: "agents",
  request: "requests",
  engine_link: "engine_link",
} as const satisfies Partial<Record<MachineName, string>>;
type Owned = keyof typeof TABLE;

/**
 * Moves one of the frontend's own machines: the state and the line of history in one
 * transaction, and only if nobody moved it in between. Null when the event changes nothing.
 */
export async function move(
  db: D1Database,
  machine: Owned,
  id: string,
  event: string,
): Promise<string | null> {
  const table = TABLE[machine];
  const now = await db
    .prepare(`SELECT state FROM ${table} WHERE id = ?`)
    .bind(id)
    .first<string>("state");
  const next = now === null ? null : step(machine, now, event);
  if (next === null || now === null) {
    console.log(JSON.stringify({ ignored: event, machine, id, state: now }));
    return null;
  }
  const [changed] = await db.batch([
    db
      .prepare(`UPDATE ${table} SET state = ? WHERE id = ? AND state = ?`)
      .bind(next.state, id, now),
    db
      .prepare(
        `INSERT INTO transitions SELECT ?1, ?2,
           (SELECT COALESCE(MAX(seq), 0) + 1 FROM transitions WHERE machine = ?1 AND id = ?2),
           ?3, ?4, ?5, ?6 WHERE changes() > 0`,
      )
      .bind(machine, id, event, now, next.state, iso()),
  ]);
  if (!changed?.meta.changes) return null;
  if (next.effects.includes("end_sessions"))
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  if (next.effects.includes("revoke_credential"))
    await db
      .prepare("UPDATE agents SET credential_hash = 'revoked:' || id WHERE id = ?")
      .bind(id)
      .run();
  return next.state;
}

/** How long the engine may be silent before the console calls it offline. */
export const BEAT_MS = 30_000;
/** The engine takes no request after its deadline, but its answer may still be on the way. */
const ANSWER_MS = 15_000;

/** Deadlines, turned into the events they stand for. Runs every minute and before what they touch is
 * read. A few at a time: a call may ask D1 fifty things on the free plan, and each costs four. */
export async function sweep(db: D1Database, at = Date.now()): Promise<void> {
  const [requests, invites, credentials, beat] = await db.batch<{ id: string }>([
    db
      .prepare("SELECT id FROM requests WHERE state = 'waiting' AND deadline < ? LIMIT 4")
      .bind(iso(at - ANSWER_MS)),
    db
      .prepare("SELECT id FROM users WHERE state = 'invited' AND deadline < ? LIMIT 2")
      .bind(iso(at)),
    db
      .prepare("SELECT id FROM agents WHERE state = 'added' AND deadline < ? LIMIT 2")
      .bind(iso(at)),
    db
      .prepare("SELECT id FROM engine_link WHERE state = 'online' AND last_seen < ?")
      .bind(iso(at - BEAT_MS)),
  ]);
  for (const r of requests!.results) await move(db, "request", r.id, "DEADLINE");
  for (const r of invites!.results) await move(db, "viewer", r.id, "INVITE_EXPIRED");
  for (const r of credentials!.results) await move(db, "agent", r.id, "CREDENTIAL_EXPIRED");
  if (beat!.results.length) await move(db, "engine_link", "engine", "BEAT_LOST");
}

/** What nobody reads any more. */
export async function prune(db: D1Database, at = Date.now()): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(iso(at)),
    db.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(iso(at)),
    db
      .prepare(
        "DELETE FROM logs WHERE rev IN (SELECT rev FROM logs WHERE at < ? ORDER BY rev LIMIT 500)",
      )
      .bind(iso(at - 30 * 86_400_000)),
  ]);
}
