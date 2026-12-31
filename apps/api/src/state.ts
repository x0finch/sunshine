import type { Message } from "@sunshine/shared/records";
import { initial, step, type MachineName } from "@sunshine/shared/machine";
import { iso } from "./env.ts";

const TABLE = {
  viewer: "users",
  agent: "agents",
  request: "requests",
  engineLink: "engineLink",
  engineLine: "engineLine",
  notice: "notices",
  phone: "phones",
  push: "pushes",
} as const satisfies Partial<Record<MachineName, string>>;
type Owned = keyof typeof TABLE;

/**
 * Moves one of the frontend's own machines: the state and the line of history in one
 * transaction, and only if nobody moved it in between. Null when the event changes nothing.
 * What is stored with it, `and`, goes by `changes() > 0`: whether it moved.
 */
export async function move(
  db: D1Database,
  machine: Owned,
  id: string,
  event: string,
  { guards, and }: { guards?: Record<string, boolean>; and?: D1PreparedStatement } = {},
): Promise<string | null> {
  const table = TABLE[machine];
  const now = await db
    .prepare(`SELECT state FROM ${table} WHERE id = ?`)
    .bind(id)
    .first<string>("state");
  const next = now === null ? null : step(machine, now, event, guards);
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
    ...(and ? [and] : []),
    ...(next.effects.includes("sayGone") ? [say(db, "gone", GONE, GONE_MS)] : []),
    ...(next.effects.includes("sayBack") ? [say(db, "back", BACK, 0)] : []),
    ...(next.effects.includes("pushToPhones")
      ? [
          db
            .prepare(
              `INSERT INTO pushes (id, notice, phone, state, due)
               SELECT ?1 || ' ' || id, ?1, id, ?2, ?3 FROM phones WHERE changes() > 0 AND state = 'on'`,
            )
            .bind(id, initial("push"), iso()),
        ]
      : []),
  ]);
  if (!changed?.meta.changes) return null;
  if (next.effects.includes("endSessions"))
    await db.prepare("DELETE FROM sessions WHERE userId = ?").bind(id).run();
  if (next.effects.includes("revokeCredential"))
    await db
      .prepare("UPDATE agents SET credentialHash = 'revoked:' || id WHERE id = ?")
      .bind(id)
      .run();
  return next.state;
}

/** A release restarts the engine, which is no news; what lasts longer is. */
export const GONE_MS = 90_000;
const REST = { of: "", quote: null, open: null };
const GONE: Message = {
  ...{ ...REST, tone: "bad", what: "引擎离线了" },
  lines: ["已经几分钟没有消息", "恢复之前，你的签名送不到它那里", "它一恢复就告诉你"],
};
const BACK: Message = { ...REST, tone: "good", what: "引擎连上了", lines: [] };
/** News of the engine's link, unless the news of its going still waits: then neither is any. */
const say = (db: D1Database, what: string, message: Message, wait: number): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO notices (id, topic, asks, text, message, about, state, at, due)
       SELECT ?1 || '-' || ?2, 'alert', 0, '', ?3, 'engineLink', ?4, ?2, ?5 WHERE changes() > 0
         AND NOT EXISTS (SELECT 1 FROM notices WHERE state = 'pending' AND id LIKE 'gone-%')`,
    )
    .bind(what, iso(), JSON.stringify(message), initial("notice"), iso(Date.now() + wait));

/** Whether the engine is on its line, which shows that it is there whenever it last called. */
export const ON_LINE = "(SELECT state FROM engineLine WHERE id = 'engine') = 'open'";
/** How long the engine may be silent before the console calls it offline. */
export const BEAT_MS = 30_000;
/** The engine takes no request after its deadline, but its answer may still be on the way. */
const ANSWER_MS = 15_000;

/** Deadlines, turned into the events they stand for. Runs every five minutes and before what they
 * touch is read. A few at a time: a call may ask D1 fifty things on the free plan, each costs four,
 * and the one every five minutes sends a message too. */
export async function sweep(db: D1Database, at = Date.now()): Promise<void> {
  const [requests, invites, credentials, beat] = await db.batch<{ id: string }>([
    db
      .prepare("SELECT id FROM requests WHERE state = 'waiting' AND deadline < ? LIMIT 2")
      .bind(iso(at - ANSWER_MS)),
    db
      .prepare("SELECT id FROM users WHERE state = 'invited' AND deadline < ? LIMIT 1")
      .bind(iso(at)),
    db
      .prepare("SELECT id FROM agents WHERE state = 'added' AND deadline < ? LIMIT 1")
      .bind(iso(at)),
    db
      .prepare(
        `SELECT id FROM engineLink WHERE state = 'online' AND lastSeen < ? AND NOT ${ON_LINE}`,
      )
      .bind(iso(at - BEAT_MS)),
  ]);
  for (const r of requests!.results) await move(db, "request", r.id, "DEADLINE");
  for (const r of invites!.results) await move(db, "viewer", r.id, "INVITE_EXPIRED");
  for (const r of credentials!.results) await move(db, "agent", r.id, "CREDENTIAL_EXPIRED");
  if (beat!.results.length) await move(db, "engineLink", "engine", "BEAT_LOST");
}

/** What nobody reads any more. */
export async function prune(db: D1Database, at = Date.now()): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expiresAt < ?").bind(iso(at)),
    db.prepare("DELETE FROM challenges WHERE expiresAt < ?").bind(iso(at)),
    db
      .prepare(
        "DELETE FROM logs WHERE rev IN (SELECT rev FROM logs WHERE at < ? ORDER BY rev LIMIT 500)",
      )
      .bind(iso(at - 30 * 86_400_000)),
  ]);
}
