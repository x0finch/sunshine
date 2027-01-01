import type { Message } from "@sunshine/shared/records";
import { initial, step, type MachineName } from "@sunshine/shared/machine";
import { and, eq, lt, sql, type SQL } from "drizzle-orm";
import { CHANGED, first, type Db, type Statement } from "./db.ts";
import { iso } from "./env.ts";
import {
  agents,
  apikey,
  engineLine,
  engineLink,
  logs,
  pointMinutes,
  notices,
  phones,
  pushes,
  requests,
  runs,
  session,
  transitions,
  user,
  verification,
} from "./schema.ts";

/** Where each of the frontend's own machines keeps its state, under the name `id`. */
const TABLE = {
  viewer: user,
  agent: agents,
  request: requests,
  engineLink,
  engineLine,
  notice: notices,
  phone: phones,
  push: pushes,
} as const satisfies Partial<Record<MachineName, unknown>>;
type Owned = keyof typeof TABLE;

/**
 * Moves one of the frontend's own machines: the state and the line of history in one
 * transaction, and only if nobody moved it in between. Null when the event changes nothing.
 * What is stored with it, `and`, goes by `CHANGED`: whether it moved.
 */
export async function move(
  db: Db,
  machine: Owned,
  id: string,
  event: string,
  { guards, and: also }: { guards?: Record<string, boolean>; and?: Statement } = {},
): Promise<string | null> {
  const table = TABLE[machine];
  const kept = await first<{ state: string }>(db, sql`SELECT state FROM ${table} WHERE id = ${id}`);
  const now = kept?.state ?? null;
  const next = now === null ? null : step(machine, now, event, guards);
  if (next === null || now === null) {
    console.log(JSON.stringify({ ignored: event, machine, id, state: now }));
    return null;
  }
  const seq = sql`(SELECT COALESCE(MAX(seq), 0) + 1 FROM ${transitions} WHERE machine = ${machine} AND id = ${id})`;
  const [changed] = await db.batch([
    db.run(sql`UPDATE ${table} SET state = ${next.state} WHERE id = ${id} AND state = ${now}`),
    db.run(
      sql`INSERT INTO ${transitions}
          SELECT ${machine}, ${id}, ${seq}, ${event}, ${now}, ${next.state}, ${iso()} WHERE ${CHANGED}`,
    ),
    ...(also ? [also] : []),
    ...(next.effects.includes("sayGone") ? [say(db, "gone", GONE, GONE_MS)] : []),
    ...(next.effects.includes("sayBack") ? [say(db, "back", BACK, 0)] : []),
    ...(next.effects.includes("pushToPhones")
      ? [
          db.run(
            sql`INSERT INTO ${pushes} (id, notice, phone, state, due)
                SELECT ${id} || ' ' || id, ${id}, id, ${initial("push")}, ${iso()} FROM ${phones}
                WHERE ${CHANGED} AND state = 'on'`,
          ),
        ]
      : []),
    ...ended(db, machine, id, next),
  ]);
  if (!changed.meta.changes) return null;
  return next.state;
}

/** What a move ends, stored with the move: somebody's sessions, an agent's credential. Each goes by
 * the state it follows from and not by `CHANGED`, so that one that finds nothing to end does not
 * keep the next from being done; they come last, so that they keep nothing else from it either. */
function ended(
  db: Db,
  machine: Owned,
  id: string,
  next: { state: string; effects: string[] },
): Statement[] {
  const moved = sql`(SELECT state FROM ${TABLE[machine]} WHERE id = ${id}) = ${next.state}`;
  const out: Statement[] = [];
  if (next.effects.includes("endSessions"))
    out.push(db.delete(session).where(and(eq(session.userId, id), moved)));
  if (next.effects.includes("revokeCredential"))
    out.push(db.delete(apikey).where(and(eq(apikey.referenceId, id), moved)));
  return out;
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
function say(db: Db, what: string, message: Message, wait: number): Statement {
  const at = iso();
  return db.run(
    sql`INSERT INTO ${notices} (id, topic, asks, text, message, about, state, at, due)
        SELECT ${what} || '-' || ${at}, 'alert', 0, '', ${JSON.stringify(message)}, 'engineLink',
          ${initial("notice")}, ${at}, ${iso(Date.now() + wait)}
        WHERE ${CHANGED}
          AND NOT EXISTS (SELECT 1 FROM ${notices} WHERE state = 'pending' AND id LIKE 'gone-%')`,
  );
}

/** Whether the engine is on its line, which shows that it is there whenever it last called. */
export const ON_LINE: SQL = sql`(SELECT state FROM ${engineLine} WHERE id = 'engine') = 'open'`;
/** How long the engine may be silent before the console calls it offline. */
export const BEAT_MS = 30_000;
/** The engine takes no request after its deadline, but its answer may still be on the way. */
const ANSWER_MS = 15_000;

/** Deadlines, turned into the events they stand for. Runs every five minutes and before what they
 * touch is read. A few at a time: a call may ask D1 fifty things on the free plan, each costs up to
 * four (the state, the move, its line of history and what it ends),
 * and the one every five minutes sends a message too. */
export async function sweep(db: Db, at = Date.now()): Promise<void> {
  const late = iso(at);
  const [asked, invites, credentials, beat] = await db.batch([
    db
      .select({ id: requests.id })
      .from(requests)
      .where(and(eq(requests.state, "waiting"), lt(requests.deadline, iso(at - ANSWER_MS))))
      .limit(2),
    db
      .select({ id: user.id })
      .from(user)
      .where(and(eq(user.state, "invited"), lt(user.deadline, late)))
      .limit(1),
    db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.state, "added"), lt(agents.deadline, late)))
      .limit(1),
    db
      .select({ id: engineLink.id })
      .from(engineLink)
      .where(
        and(
          eq(engineLink.state, "online"),
          lt(engineLink.lastSeen, iso(at - BEAT_MS)),
          sql`NOT ${ON_LINE}`,
        ),
      ),
  ]);
  for (const r of asked) await move(db, "request", r.id, "DEADLINE");
  for (const r of invites) await move(db, "viewer", r.id, "INVITE_EXPIRED");
  for (const r of credentials) await move(db, "agent", r.id, "CREDENTIAL_EXPIRED");
  if (beat.length) await move(db, "engineLink", "engine", "BEAT_LOST");
}

/** Minutes of points deleted in one statement. */
const MINUTES_AT_ONCE = 1000;
/** The most deleted in a night: each is two rows written, its own and its index's, of the 100,000 a
 * day D1 allows. A minute a figure is 1,440 a day. */
const MINUTES_A_NIGHT = 10_000;

/** Runs deleted in one statement, and the most in a night: a strategy that runs every five minutes
 * keeps some 300 a day. */
const RUNS_AT_ONCE = 500;
const RUNS_A_NIGHT = 5_000;

/** What nobody reads any more. */
export async function prune(db: Db, at = Date.now()): Promise<void> {
  const old = iso(at - 30 * 86_400_000);
  // A figure's every point is kept for a week, a minute to a row; of what is older, `metrics` has
  // one an hour. A thousand rows to a statement, as D1 asks of a large delete, and no more in a night
  // than D1's writes of a day allow: what is left goes the next night.
  const week = iso(at - 7 * 86_400_000).slice(0, 16);
  const counted = await db.get<{ n: number }>(
    sql`SELECT count(*) n FROM ${pointMinutes} WHERE minute < ${week}`,
  );
  const oldMinutes = counted?.n ?? 0;
  const parts = Math.ceil(Math.min(oldMinutes, MINUTES_A_NIGHT) / MINUTES_AT_ONCE);
  const oldRuns = await db.get<{ n: number }>(
    sql`SELECT count(*) n FROM ${runs} WHERE at < ${old}`,
  );
  const runParts = Math.ceil(Math.min(oldRuns?.n ?? 0, RUNS_A_NIGHT) / RUNS_AT_ONCE);
  await db.batch([
    db.delete(session).where(lt(session.expiresAt, new Date(at))),
    db.delete(verification).where(lt(verification.expiresAt, new Date(at))),
    db.run(
      sql`DELETE FROM ${logs}
          WHERE rev IN (SELECT rev FROM ${logs} WHERE at < ${old} ORDER BY rev LIMIT 500)`,
    ),
    ...Array.from({ length: runParts }, () =>
      db.run(
        sql`DELETE FROM ${runs}
            WHERE rev IN (SELECT rev FROM ${runs} WHERE at < ${old} ORDER BY rev LIMIT ${RUNS_AT_ONCE})`,
      ),
    ),
    ...Array.from({ length: parts }, () =>
      db.run(
        sql`DELETE FROM ${pointMinutes} WHERE (strategy, name, minute) IN
            (SELECT strategy, name, minute FROM ${pointMinutes} WHERE minute < ${week}
             ORDER BY minute LIMIT ${MINUTES_AT_ONCE})`,
      ),
    ),
  ]);
}
