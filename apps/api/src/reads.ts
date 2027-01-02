import type {
  Board,
  Funds,
  KeysPage,
  OrderPage,
  People,
  Metrics,
  StrategyPage,
  VersionPage,
} from "@sunshine/shared/views";
import type {
  EngineRecord,
  KeyRecord,
  LogLine,
  NoticeRecord,
  OrderRecord,
  RunRecord,
  RunsPage,
  StrategyRecord,
  Transition,
  VersionRecord,
} from "@sunshine/shared/records";
import type { Locked } from "@sunshine/shared/requests";
import { and, desc, eq, gte, inArray, ne, sql, type SQL } from "drizzle-orm";
import { dbOf, first, type Db } from "./db.ts";
import { DAY, iso, Refusal, type Env } from "./env.ts";
import { messageOf, type Said } from "./messages.ts";
import { spkiOf } from "./passkeys.ts";
import {
  agents,
  engineLink,
  lockedKeys,
  logs as logLines,
  metrics as figures,
  notices as said,
  passkey,
  records,
  requests,
  runs as runRows,
  transitions,
  user,
  versions,
} from "./schema.ts";
import { ON_LINE, sweep } from "./state.ts";

/** A version without its files, and the name its manifest gives the strategy. */
const VERSION = {
  ...{ id: versions.id, package: versions.package },
  name: sql<string>`json_extract(json_extract(${versions.files}, '$."manifest.json"'), '$.name')`.as(
    "name",
  ),
  ...{ type: versions.type, n: versions.n, release: versions.release, state: versions.state },
  ...{ draftOf: versions.draftOf, draftNth: versions.draftNth },
  ...{ hash: versions.hash, author: versions.author, base: versions.base, note: versions.note },
  ...{ createdAt: versions.createdAt, blocked: versions.blocked, dropped: versions.dropped },
  ...{ result: versions.result, display: versions.display },
};
/** Of the drafts of a strategy that wait, the one handed in last: where the owner begins. */
const WAITS = sql`${versions.state} = 'submitted' AND ${versions.n} = (SELECT MAX(n) FROM ${versions} o
  WHERE o.package = ${versions.package} AND o.state = 'submitted')`;
/** What a draft is called, as its two columns have it. */
interface Round {
  draftOf: number | null;
  draftNth: number | null;
}
type VersionRow = Omit<VersionRecord, "dropped" | "draft"> & {
  dropped: string;
  type: string;
} & Round;
const draftOf = ({ draftOf: of, draftNth: nth }: Round): VersionRecord["draft"] =>
  of === null || nth === null ? null : { of, nth };
const version = ({
  draftOf: of,
  draftNth: nth,
  ...r
}: VersionRow): VersionRecord & {
  type: string;
} => ({
  ...r,
  draft: draftOf({ draftOf: of, draftNth: nth }),
  dropped: JSON.parse(r.dropped) as string[],
});
const versionsWhere = (db: Db, where: SQL | undefined) =>
  db.select(VERSION).from(versions).where(where);
const data = <T>(rows: { data: string }[]): T[] => rows.map((r) => JSON.parse(r.data) as T);
const recordsOf = (db: Db, kind: string) =>
  db.select({ data: records.data }).from(records).where(eq(records.kind, kind));
/** A day more than the longest span shown, for what the first of it changed. */
const FUNDS_DAYS = 62;
const OPEN = ["waiting", "recorded", "sent", "checking", "resign"];

/** Signed, handed over and not answered. Once its deadline passed with the engine there, the
 * engine never had it: then nothing hangs on it. */
const SIGNED = sql`SELECT DISTINCT target FROM ${requests} WHERE kind = 'signOrder' AND (state = 'waiting'
  OR (state = 'expired' AND (SELECT state FROM ${engineLink}) = 'offline'))`;

/** How many orders and versions wait for the owner, as the console counts them (`toDo`). */
export async function toDo(db: Db): Promise<number> {
  const counted = await first<{ n: number }>(
    db,
    sql`SELECT (SELECT count(*) FROM ${records} INDEXED BY records_state WHERE kind = 'order'
            AND state IN ('waiting', 'resign') AND id NOT IN (${SIGNED}))
          + (SELECT count(*) FROM ${versions} WHERE ${WAITS}) n`,
  );
  return counted?.n ?? 0;
}

/** What an engine from before the overview says of a strategy: the console is released before it. */
const whole = (s: StrategyRecord): StrategyRecord => ({ ...s, overview: s.overview ?? [] });

export async function board(env: Env): Promise<Board> {
  const db = dbOf(env);
  await sweep(db);
  const [link, engine, strategies, orders, signed, waiting, stop, known] = await db.batch([
    // On its line the engine is there now, whenever it last called.
    db.get<Board["link"]>(
      sql`SELECT state, CASE WHEN ${ON_LINE} THEN ${iso()} ELSE lastSeen END lastSeen FROM ${engineLink}`,
    ),
    recordsOf(db, "engine"),
    // What each has is for its own page: together they would be megabytes every few seconds.
    db
      .select({ data: sql<string>`json_set(${records.data}, '$.report', json('{}'))`.as("data") })
      .from(records)
      .where(eq(records.kind, "strategy"))
      .orderBy(records.id),
    db.all<{ data: string }>(
      sql`SELECT data FROM ${records} INDEXED BY records_state
          WHERE kind = 'order' AND ${inArray(records.state, OPEN)} ORDER BY at`,
    ),
    db.all<{ target: string }>(SIGNED),
    versionsWhere(db, WAITS).orderBy(desc(versions.seq)).limit(50),
    db
      .select({ id: requests.id })
      .from(requests)
      .where(and(eq(requests.kind, "stop"), eq(requests.state, "waiting")))
      .limit(1),
    db.all<{ known: number }>(
      sql`SELECT 1 known FROM ${records} e, json_each(e.data, '$.owner') k
            JOIN ${passkey} p ON p.credentialID = k.value JOIN ${user} u ON u.id = p.userId
          WHERE e.kind = 'engine' AND u.role = 'owner' LIMIT 1`,
    ),
  ]);
  return {
    link: link!,
    engine: data<EngineRecord>(engine)[0] ?? null,
    strategies: data<StrategyRecord>(strategies).map(whole),
    orders: data(orders),
    signed: signed.map((r) => r.target),
    versions: waiting.map(version),
    stopping: stop.length > 0,
    knowsOwner: known.length > 0,
  };
}

/** The versions somebody has decided on, the newest first. */
export async function reviewed(env: Env): Promise<Board["versions"]> {
  const decided = await versionsWhere(dbOf(env), ne(versions.state, "submitted"))
    .orderBy(desc(versions.seq))
    .limit(100);
  return decided.map(version);
}

// The figures are many and D1 counts every row it looks at, so each day's last is looked up on its
// own and not found by reading all of them.
/** What each strategy had at the end of each day of a reader whose clock is `offset` minutes ahead of UTC. */
export async function funds(env: Env, offset: number): Promise<Funds> {
  const ahead = `${offset} minutes`;
  const back = `${-offset} minutes`;
  const results = await dbOf(env).all<{ strategy: string; day: string; value: number }>(
    sql`WITH RECURSIVE n(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM n WHERE n < ${FUNDS_DAYS}),
          day AS MATERIALIZED (SELECT date('now', ${ahead}, -n || ' days') day FROM n),
          span AS MATERIALIZED (SELECT day, strftime('%Y-%m-%dT%H:%M:%fZ', day, ${back}) a,
            strftime('%Y-%m-%dT%H:%M:%fZ', day, '+1 day', ${back}) b FROM day)
        SELECT * FROM (SELECT r.id strategy, day, (SELECT value FROM ${figures} WHERE strategy = r.id
            AND name = r.data ->> '$.funds.metric' AND at >= a AND at < b ORDER BY at DESC LIMIT 1) value
          FROM ${records} r CROSS JOIN span WHERE r.kind = 'strategy') WHERE value IS NOT NULL ORDER BY 1, 2`,
  );
  const out: Funds = {};
  for (const { strategy, day, value } of results) (out[strategy] ??= []).push({ day, value });
  return out;
}

const steps = (db: Db, machine: string, id: string) =>
  db
    .select({
      ...{ machine: transitions.machine, id: transitions.id, seq: transitions.seq },
      event: transitions.event,
      from: sql<string>`${transitions.fromState}`.as("from"),
      to: sql<string>`${transitions.toState}`.as("to"),
      at: transitions.at,
    })
    .from(transitions)
    .where(and(eq(transitions.machine, machine), eq(transitions.id, id)))
    .orderBy(transitions.seq)
    .limit(200);

export async function orders(env: Env, strategy: string | null): Promise<OrderRecord[]> {
  // Of every strategy where none is named, by nothing or by an empty name.
  const of = strategy ? eq(records.strategy, strategy) : undefined;
  const found = await dbOf(env)
    .select({ data: records.data })
    .from(records)
    .where(and(eq(records.kind, "order"), of))
    .orderBy(desc(records.at))
    .limit(200);
  return data(found);
}

export async function order(env: Env, id: string): Promise<OrderPage> {
  const db = dbOf(env);
  await sweep(db);
  const asks = sql`(SELECT data ->> '$.version' FROM ${records} WHERE kind = 'order' AND id = ${id})`;
  const [o, asker, s, e, link, signed] = await db.batch([
    db
      .select({ data: records.data })
      .from(records)
      .where(and(eq(records.kind, "order"), eq(records.id, id))),
    db
      .select({
        release: versions.release,
        ...{ draftOf: versions.draftOf, draftNth: versions.draftNth },
      })
      .from(versions)
      .where(eq(versions.id, asks)),
    steps(db, "order", id),
    recordsOf(db, "engine"),
    db.select({ state: engineLink.state }).from(engineLink),
    db.all<{ target: string }>(sql`${SIGNED} AND target = ${id}`),
  ]);
  const found = data<OrderRecord>(o)[0];
  const asked = asker[0];
  if (found === undefined) throw new Refusal(404, "没有这张订单");
  const engine = data<EngineRecord>(e)[0] ?? null;
  return {
    order: found,
    version: asked === undefined ? null : { release: asked.release, draft: draftOf(asked) },
    steps: s satisfies Transition[],
    sealKey: engine?.sealKey ?? "",
    engine,
    signed: ["waiting", "resign"].includes(found.state) && signed.length > 0,
    link: link[0]!.state,
    now: iso(),
  };
}

/** `days` of each metric in at most 300 points: the last value of each equal stretch of time. */
export async function metrics(env: Env, id: string, days: number): Promise<Metrics> {
  const since = iso(Date.now() - days * DAY);
  // Without MATERIALIZED SQLite works out the stretch again for every row.
  const results = await dbOf(env).all<{ name: string; at: string; value: number }>(
    sql`WITH m AS MATERIALIZED (SELECT name, at, value FROM ${figures} WHERE strategy = ${id} AND at > ${since}),
          s AS MATERIALIZED (SELECT MAX(1, (unixepoch(MAX(at)) - unixepoch(MIN(at))) / 300) stretch FROM m)
        SELECT name, MAX(at) at, value FROM m, s GROUP BY name, unixepoch(at) / stretch ORDER BY name, at`,
  );
  const out: Metrics = {};
  for (const m of results) {
    const to = (out[m.name] ??= { at: [], value: [] });
    to.at.push(m.at);
    to.value.push(m.value);
  }
  return out;
}

export async function strategy(env: Env, id: string): Promise<StrategyPage> {
  const db = dbOf(env);
  await sweep(db);
  const [s, all, history, params] = await db.batch([
    db
      .select({ data: records.data })
      .from(records)
      .where(and(eq(records.kind, "strategy"), eq(records.id, id))),
    versionsWhere(db, eq(versions.package, id)).orderBy(desc(versions.n)).limit(100),
    steps(db, "strategyRun", id),
    db.all<{ at: string; name: string; value: string }>(
      sql`SELECT createdAt at, j.key name, json_quote(j.value) value
          FROM ${requests}, json_each(request, '$.params') j
          WHERE kind = 'setParams' AND target = ${id} AND state = 'applied' ORDER BY createdAt DESC LIMIT 50`,
    ),
  ]);
  const rows = all.map(version);
  if (rows.length === 0) throw new Refusal(404, "没有这个策略");
  const shown = rows.find((v) => v.state === "current") ?? rows[0]!;
  // Its page comes apart: this is asked for every three seconds.
  const part = await db
    .select({ manifest: sql<string>`${versions.files} ->> '$."manifest.json"'`.as("manifest") })
    .from(versions)
    .where(eq(versions.id, shown.id));
  return {
    strategy: data<StrategyRecord>(s).map(whole)[0] ?? null,
    manifest: JSON.parse(part[0]!.manifest) as unknown,
    versions: rows,
    steps: history satisfies Transition[],
    params: params.map((p) => ({ ...p, value: JSON.parse(p.value) as unknown })),
  };
}

/** The page a version brings, which never changes. Null where it has none, as one of a time with other rules. */
export async function versionHtml(env: Env, id: string): Promise<{ html: string | null }> {
  const found = await dbOf(env)
    .select({ html: sql<string | null>`${versions.files} ->> '$."page.html"'`.as("html") })
    .from(versions)
    .where(eq(versions.id, id));
  if (found[0] === undefined) throw new Refusal(404, "没有这个版本");
  return found[0];
}

/** A version beside the one now running: what a reviewer decides on is that difference. The pages
 * come apart (`versionHtml`): two of half a megabyte would cost more CPU than a request has. */
export async function versionPage(env: Env, id: string): Promise<VersionPage> {
  const db = dbOf(env);
  const [v] = await versionsWhere(db, eq(versions.id, id));
  if (v === undefined) throw new Refusal(404, "没有这个版本");
  const files = async (which: string) => {
    const kept = await db
      .select({ files: sql<string>`json_remove(${versions.files}, '$."page.html"')`.as("files") })
      .from(versions)
      .where(eq(versions.id, which));
    return JSON.parse(kept[0]!.files) as Record<string, string>;
  };
  const idWhere = async (where: SQL | undefined) => {
    const found = await db.select({ id: versions.id }).from(versions).where(where);
    return found[0]?.id ?? null;
  };
  const other =
    (await idWhere(
      and(eq(versions.package, v.package), eq(versions.state, "current"), ne(versions.id, id)),
    )) ?? (await idWhere(and(eq(versions.id, v.base), eq(versions.package, v.package))));
  // What the owner asked of it last, and what came of that: the requests are kept as they were made.
  const asked = async (kinds: string[]) => {
    const last = await db
      .select({
        state: requests.state,
        answer: requests.answer,
        reason: sql<string | null>`${requests.request} ->> '$.reason'`.as("reason"),
      })
      .from(requests)
      .where(and(eq(requests.target, id), inArray(requests.kind, kinds)))
      .orderBy(desc(requests.createdAt))
      .limit(1);
    return last[0];
  };
  const drafts = await versionsWhere(
    db,
    and(eq(versions.package, v.package), inArray(versions.state, ["submitted", "rejected"])),
  )
    .orderBy(versions.n)
    .limit(50);
  const tried = await asked(["approve", "rollBack"]);
  const rejected = await asked(["rejectVersion"]);
  return {
    version: version(v),
    failed: tried?.state === "failed" ? tried.answer : "",
    reason: (rejected?.state === "applied" && rejected.reason) || "",
    drafts: drafts.map(version),
    files: await files(id),
    against: other === null ? null : { id: other, files: await files(other) },
    steps: await steps(db, "packageVersion", id),
  };
}

/** What there is to know. What asks for a decision waits among the approvals and is not here
    again; what is said of keys is the owner's alone, as the keys are. */
export async function notices(env: Env, owner: boolean): Promise<NoticeRecord[]> {
  const results = await dbOf(env).all<Omit<NoticeRecord, "message"> & Said>(
    sql`SELECT id, topic, text, message, state, count, at FROM ${said}
        WHERE NOT asks AND state NOT IN ('merged', 'dropped') AND NOT (state = 'pending' AND due > ${iso()})
          AND (${owner ? 1 : 0} OR topic != 'key') ORDER BY at DESC LIMIT 100`,
  );
  return results.map(({ text, message, ...n }) => ({
    ...n,
    message: messageOf({ text, message }),
  }));
}

/** Runs in a page of them. */
const RUNS_A_PAGE = 30;

/** A page of a strategy's runs, the newest first, before the one named; without their steps. */
export async function runsOf(env: Env, strategy: string, before: number): Promise<RunsPage> {
  const upTo = before > 0 ? before : Number.MAX_SAFE_INTEGER;
  const found = await dbOf(env).all<RunsPage["runs"][number]>(
    sql`SELECT rev id, strategy, version, title, at, took, end, last FROM ${runRows}
        WHERE strategy = ${strategy} AND rev < ${upTo} ORDER BY rev DESC LIMIT ${RUNS_A_PAGE + 1}`,
  );
  const more = found.length > RUNS_A_PAGE;
  const page = found.slice(0, RUNS_A_PAGE);
  return { runs: page, next: more ? page.at(-1)!.id : null };
}

/** One run, with its steps. */
export async function run(env: Env, id: number): Promise<RunRecord> {
  const row = await first<Omit<RunRecord, "steps"> & { steps: string }>(
    dbOf(env),
    sql`SELECT strategy, version, title, at, took, end, last, steps, left FROM ${runRows}
        WHERE rev = ${id}`,
  );
  if (row === null) throw new Refusal(404, "没有这次运行");
  return { ...row, steps: JSON.parse(row.steps) as RunRecord["steps"] };
}

/** How much of the logs one call reads: the Worker's CPU goes by the length. */
const LOG_CHARACTERS = 200_000;

/** The last lines, at most 200, and fewer when they are long. */
export const logs = (env: Env, strategy: string): Promise<LogLine[]> =>
  dbOf(env).all<LogLine>(
    sql`SELECT strategy, version, at, level, text
        FROM (SELECT *, SUM(length(text)) OVER (ORDER BY rev DESC) upto
          FROM (SELECT * FROM ${logLines} WHERE strategy = ${strategy} ORDER BY rev DESC LIMIT 200))
        WHERE upto <= ${LOG_CHARACTERS}`,
  );

export async function keys(env: Env): Promise<KeysPage> {
  const db = dbOf(env);
  const [found, engine] = await db.batch([
    db.all<{ data: string }>(
      sql`SELECT data FROM ${records} WHERE kind = 'key' AND state IN ('checking', 'usable', 'dead')
          ORDER BY data ->> '$.capability', data ->> '$.account', data ->> '$.signing' DESC,
            data ->> '$.secret', id`,
    ),
    recordsOf(db, "engine"),
  ]);
  return {
    keys: data<KeyRecord>(found),
    sealKey: data<EngineRecord>(engine)[0]?.sealKey ?? "",
  };
}

export async function lockedKey(env: Env, id: string): Promise<Locked> {
  const { credential, iv, data: locked } = lockedKeys;
  const found = await dbOf(env)
    .select({ credential, iv, data: locked })
    .from(lockedKeys)
    .where(eq(lockedKeys.id, id));
  if (found[0] === undefined) throw new Refusal(404, "这把交易密钥不在了");
  return found[0];
}

export async function people(env: Env): Promise<People> {
  const db = dbOf(env);
  await sweep(db);
  const [owner, ownerKeys, added, viewers] = await db.batch([
    db.select({ name: user.name }).from(user).where(eq(user.role, "owner")),
    db
      .select({ id: passkey.credentialID, publicKey: passkey.publicKey })
      .from(passkey)
      .innerJoin(user, eq(user.id, passkey.userId))
      .where(eq(user.role, "owner")),
    db
      .select({
        ...{ id: agents.id, name: agents.name, state: agents.state, createdAt: agents.createdAt },
        submitted: db
          .$count(
            versions,
            and(eq(versions.author, agents.name), gte(versions.createdAt, agents.createdAt)),
          )
          .as("submitted"),
      })
      .from(agents)
      .orderBy(agents.createdAt),
    db
      .select({ id: user.id, name: user.name, state: user.state, createdAt: user.createdAt })
      .from(user)
      .where(eq(user.role, "viewer"))
      .orderBy(user.createdAt),
  ]);
  return {
    owner: {
      name: owner[0]!.name,
      keys: ownerKeys.map((k) => ({ id: k.id, spki: spkiOf(k.publicKey) })),
    },
    agents: added,
    viewers: viewers.map((v) => ({ ...v, createdAt: v.createdAt.toISOString() })),
  };
}
