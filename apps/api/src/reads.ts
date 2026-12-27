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
  StrategyRecord,
  Transition,
  VersionRecord,
} from "@sunshine/shared/records";
import type { Locked } from "@sunshine/shared/requests";
import type { AnyManifest, PageSpec } from "@sunshine/shared/package";
import { DAY, iso, Refusal, type Env } from "./env.ts";
import { messageOf, type Said } from "./messages.ts";
import { sweep } from "./state.ts";

const VERSION =
  "id, package, json_extract(json_extract(files, '$.\"manifest.json\"'), '$.name') AS name, type, n, state, hash, author, base, note, created_at, blocked, dropped, result, display";
type VersionRow = Omit<VersionRecord, "dropped" | "display"> & {
  dropped: string;
  display: number;
  type: string;
};
const version = (r: VersionRow): VersionRecord & { type: string } => ({
  ...r,
  dropped: JSON.parse(r.dropped) as string[],
  display: r.display === 1,
});
const data = <T>(rows: { data: string }[]): T[] => rows.map((r) => JSON.parse(r.data) as T);
/** A day more than the longest span shown, for what the first of it changed. */
const FUNDS_DAYS = 62;
const OPEN = "('waiting', 'recorded', 'sent', 'checking', 'resign')";

/** Signed, handed over and not answered. Once its deadline passed with the engine there, the
 * engine never had it: then nothing hangs on it. */
const SIGNED = `SELECT DISTINCT target FROM requests WHERE kind = 'sign_order' AND (state = 'waiting'
  OR (state = 'expired' AND (SELECT state FROM engine_link) = 'offline'))`;

/** How many orders and versions wait for the owner, as the console counts them (`toDo`). */
export const toDo = async (db: D1Database): Promise<number> =>
  (await db
    .prepare(
      `SELECT (SELECT count(*) FROM records INDEXED BY records_state WHERE kind = 'order'
           AND state IN ('waiting', 'resign') AND id NOT IN (${SIGNED}))
         + (SELECT count(*) FROM versions WHERE state = 'submitted') n`,
    )
    .first<number>("n"))!;

/** What an engine from before the overview says of a strategy: the console is released before it. */
const whole = (s: StrategyRecord): StrategyRecord => ({ ...s, overview: s.overview ?? [] });

export async function board(env: Env): Promise<Board> {
  await sweep(env.DB);
  const db = env.DB;
  const [link, engine, strategies, orders, signed, versions, stop, known] = await db.batch([
    db.prepare("SELECT state, last_seen FROM engine_link"),
    db.prepare("SELECT data FROM records WHERE kind = 'engine'"),
    // What each has is for its own page: together they would be megabytes every few seconds.
    db.prepare(
      "SELECT json_set(data, '$.report', json('{}')) data FROM records WHERE kind = 'strategy' ORDER BY id",
    ),
    db.prepare(
      `SELECT data FROM records INDEXED BY records_state WHERE kind = 'order' AND state IN ${OPEN} ORDER BY at`,
    ),
    db.prepare(SIGNED),
    db.prepare(
      `SELECT ${VERSION} FROM versions WHERE state = 'submitted' ORDER BY seq DESC LIMIT 50`,
    ),
    db.prepare("SELECT 1 FROM requests WHERE kind = 'stop' AND state = 'waiting' LIMIT 1"),
    db.prepare(
      `SELECT 1 FROM records e, json_each(e.data, '$.owner') k JOIN passkeys p ON p.id = k.value
         JOIN users u ON u.id = p.user_id WHERE e.kind = 'engine' AND u.role = 'owner' LIMIT 1`,
    ),
  ]);
  return {
    link: link!.results[0] as Board["link"],
    engine: data<EngineRecord>(engine!.results as { data: string }[])[0] ?? null,
    strategies: data<StrategyRecord>(strategies!.results as { data: string }[]).map(whole),
    orders: data(orders!.results as { data: string }[]),
    signed: (signed!.results as { target: string }[]).map((r) => r.target),
    versions: (versions!.results as VersionRow[]).map(version),
    stopping: stop!.results.length > 0,
    knows_owner: known!.results.length > 0,
  };
}

/** The versions somebody has decided on, the newest first. */
export const reviewed = async (env: Env): Promise<Board["versions"]> =>
  (
    await VERSION_ROW(env, "state != 'submitted' ORDER BY seq DESC LIMIT 100").all<VersionRow>()
  ).results.map(version);

// The figures are many and D1 counts every row it looks at, so each day's last is looked up on its
// own and not found by reading all of them.
/** What each strategy had at the end of each day of a reader whose clock is `offset` minutes ahead of UTC. */
export async function funds(env: Env, offset: number): Promise<Funds> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE n(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM n WHERE n < ?2),
       day AS MATERIALIZED (SELECT date('now', ?1, -n || ' days') day FROM n),
       span AS MATERIALIZED (SELECT day, strftime('%Y-%m-%dT%H:%M:%fZ', day, ?3) a,
         strftime('%Y-%m-%dT%H:%M:%fZ', day, '+1 day', ?3) b FROM day)
     SELECT * FROM (SELECT r.id strategy, day, (SELECT value FROM metrics WHERE strategy = r.id
         AND name = r.data ->> '$.funds.metric' AND at >= a AND at < b ORDER BY at DESC LIMIT 1) value
       FROM records r CROSS JOIN span WHERE r.kind = 'strategy') WHERE value IS NOT NULL ORDER BY 1, 2`,
  )
    .bind(`${offset} minutes`, FUNDS_DAYS, `${-offset} minutes`)
    .all<{ strategy: string; day: string; value: number }>();
  const out: Funds = {};
  for (const { strategy, day, value } of results) (out[strategy] ??= []).push({ day, value });
  return out;
}

const steps = (env: Env, machine: string, id: string) =>
  env.DB.prepare(
    "SELECT machine, id, seq, event, from_state AS 'from', to_state AS 'to', at FROM transitions WHERE machine = ? AND id = ? ORDER BY seq LIMIT 200",
  ).bind(machine, id);

export async function orders(env: Env, strategy: string | null): Promise<OrderRecord[]> {
  const q = strategy
    ? env.DB.prepare(
        "SELECT data FROM records WHERE kind = 'order' AND strategy = ? ORDER BY at DESC LIMIT 200",
      ).bind(strategy)
    : env.DB.prepare("SELECT data FROM records WHERE kind = 'order' ORDER BY at DESC LIMIT 200");
  return data((await q.all<{ data: string }>()).results);
}

export async function order(env: Env, id: string): Promise<OrderPage> {
  await sweep(env.DB);
  const [o, s, e, link, signed] = await env.DB.batch([
    env.DB.prepare("SELECT data FROM records WHERE kind = 'order' AND id = ?").bind(id),
    steps(env, "order", id),
    env.DB.prepare("SELECT data FROM records WHERE kind = 'engine'"),
    env.DB.prepare("SELECT state FROM engine_link"),
    env.DB.prepare(`${SIGNED} AND target = ?`).bind(id),
  ]);
  const found = data<OrderRecord>(o!.results as { data: string }[])[0];
  if (found === undefined) throw new Refusal(404, "没有这张订单");
  const engine = data<EngineRecord>(e!.results as { data: string }[])[0] ?? null;
  return {
    order: found,
    steps: s!.results as Transition[],
    seal_key: engine?.seal_key ?? "",
    engine,
    signed: ["waiting", "resign"].includes(found.state) && signed!.results.length > 0,
    link: (link!.results[0] as { state: string }).state,
    now: iso(),
  };
}

const VERSION_ROW = (env: Env, where: string, ...values: unknown[]) =>
  env.DB.prepare(`SELECT ${VERSION} FROM versions WHERE ${where}`).bind(...values);
const parse = (files: string) => {
  const f = JSON.parse(files) as Record<string, string>;
  return {
    files: f,
    manifest: JSON.parse(f["manifest.json"]!) as AnyManifest,
    page: f["ui.json"] ? (JSON.parse(f["ui.json"]) as PageSpec) : null,
  };
};

/** `days` of each metric in at most 300 points: the last value of each equal stretch of time. */
export async function metrics(env: Env, id: string, days: number): Promise<Metrics> {
  // Without MATERIALIZED SQLite works out the stretch again for every row.
  const { results } = await env.DB.prepare(
    `WITH m AS MATERIALIZED (SELECT name, at, value FROM metrics WHERE strategy = ?1 AND at > ?2),
       s AS MATERIALIZED (SELECT MAX(1, (unixepoch(MAX(at)) - unixepoch(MIN(at))) / 300) stretch FROM m)
     SELECT name, MAX(at) at, value FROM m, s GROUP BY name, unixepoch(at) / stretch ORDER BY name, at`,
  )
    .bind(id, iso(Date.now() - days * DAY))
    .all<{ name: string; at: string; value: number }>();
  const out: Metrics = {};
  for (const m of results) {
    const to = (out[m.name] ??= { at: [], value: [] });
    to.at.push(m.at);
    to.value.push(m.value);
  }
  return out;
}

export async function strategy(env: Env, id: string): Promise<StrategyPage> {
  await sweep(env.DB);
  const db = env.DB;
  const [s, versions, history, switched, params] = await db.batch([
    db.prepare("SELECT data FROM records WHERE kind = 'strategy' AND id = ?").bind(id),
    VERSION_ROW(env, "package = ? ORDER BY n DESC LIMIT 100", id),
    steps(env, "strategy_run", id),
    db
      .prepare(
        "SELECT at, id AS version FROM transitions WHERE machine = 'package_version' AND to_state = 'current' AND id LIKE ? || '@%' ORDER BY at",
      )
      .bind(id),
    db
      .prepare(
        `SELECT created_at at, j.key name, json_quote(j.value) value FROM requests, json_each(request, '$.params') j
         WHERE kind = 'set_params' AND target = ? AND state = 'applied' ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(id),
  ]);
  const rows = (versions!.results as VersionRow[]).map(version);
  if (rows.length === 0) throw new Refusal(404, "没有这个策略");
  const shown = rows.find((v) => v.state === "current") ?? rows[0]!;
  const files = parse(
    (await db
      // Its page comes apart: this is asked for every three seconds.
      .prepare(
        `SELECT json_remove(files, '$."page.html"', '$."strategy.ts"') files FROM versions WHERE id = ?`,
      )
      .bind(shown.id)
      .first<string>("files"))!,
  );
  return {
    strategy: data<StrategyRecord>(s!.results as { data: string }[]).map(whole)[0] ?? null,
    manifest: files.manifest,
    page: files.page,
    versions: rows,
    steps: history!.results as Transition[],
    switches: switched!.results as StrategyPage["switches"],
    params: (params!.results as { at: string; name: string; value: string }[]).map((p) => ({
      ...p,
      value: JSON.parse(p.value) as unknown,
    })),
  };
}

/** The page a version brings, which never changes. Null for one of the older form. */
export async function versionHtml(env: Env, id: string): Promise<{ html: string | null }> {
  const v = await env.DB.prepare(`SELECT files ->> '$."page.html"' html FROM versions WHERE id = ?`)
    .bind(id)
    .first<{ html: string | null }>();
  if (v === null) throw new Refusal(404, "没有这个版本");
  return v;
}

/** A version beside the one now running: what a reviewer decides on is that difference. The pages
 * come apart (`versionHtml`): two of half a megabyte would cost more CPU than a request has. */
export async function versionPage(env: Env, id: string): Promise<VersionPage> {
  const v = await VERSION_ROW(env, "id = ?", id).first<VersionRow>();
  if (v === null) throw new Refusal(404, "没有这个版本");
  const files = async (which: string) =>
    JSON.parse(
      (await env.DB.prepare(
        `SELECT json_remove(files, '$."page.html"') files FROM versions WHERE id = ?`,
      )
        .bind(which)
        .first<string>("files"))!,
    ) as Record<string, string>;
  const other =
    (await env.DB.prepare(
      "SELECT id FROM versions WHERE package = ? AND state = 'current' AND id != ?",
    )
      .bind(v.package, id)
      .first<string>("id")) ??
    (await env.DB.prepare("SELECT id FROM versions WHERE id = ? AND package = ?")
      .bind(v.base, v.package)
      .first<string>("id"));
  return {
    version: version(v),
    files: await files(id),
    against: other === null ? null : { id: other, files: await files(other) },
    steps: (await steps(env, "package_version", id).all<Transition>()).results,
  };
}

/** What there is to know. What asks for a decision waits among the approvals and is not here
    again; what is said of keys is the owner's alone, as the keys are. */
export const notices = async (env: Env, owner: boolean): Promise<NoticeRecord[]> => {
  const { results } = await env.DB.prepare(
    `SELECT id, topic, text, message, state, count, at FROM notices
       WHERE NOT asks AND state NOT IN ('merged', 'dropped') AND NOT (state = 'pending' AND due > ?)
         AND (? OR topic != 'key') ORDER BY at DESC LIMIT 100`,
  )
    .bind(iso(), owner ? 1 : 0)
    .all<Omit<NoticeRecord, "message"> & Said>();
  return results.map(({ text, message, ...n }) => ({
    ...n,
    message: messageOf({ text, message }),
  }));
};

/** How much of the logs one call reads: the Worker's CPU goes by the length. */
const LOG_CHARACTERS = 200_000;

/** The last lines, at most 200, and fewer when they are long. */
export const logs = async (env: Env, strategy: string): Promise<LogLine[]> =>
  (
    await env.DB.prepare(
      `SELECT strategy, version, at, level, text FROM (SELECT *, SUM(length(text)) OVER (ORDER BY rev DESC) upto
         FROM (SELECT * FROM logs WHERE strategy = ?1 ORDER BY rev DESC LIMIT 200)) WHERE upto <= ?2`,
    )
      .bind(strategy, LOG_CHARACTERS)
      .all<LogLine>()
  ).results;

export async function keys(env: Env): Promise<KeysPage> {
  const [found, engine] = await env.DB.batch([
    env.DB.prepare(
      "SELECT data FROM records WHERE kind = 'key' AND state IN ('checking', 'usable', 'dead') ORDER BY data ->> '$.venue', data ->> '$.account', data ->> '$.role' DESC, id",
    ),
    env.DB.prepare("SELECT data FROM records WHERE kind = 'engine'"),
  ]);
  return {
    keys: data<KeyRecord>(found!.results as { data: string }[]),
    seal_key: data<EngineRecord>(engine!.results as { data: string }[])[0]?.seal_key ?? "",
  };
}

export async function lockedKey(env: Env, id: string): Promise<Locked> {
  const k = await env.DB.prepare("SELECT credential, iv, data FROM locked_keys WHERE id = ?")
    .bind(id)
    .first<Locked>();
  if (k === null) throw new Refusal(404, "这把交易密钥不在了");
  return k;
}

export async function people(env: Env): Promise<People> {
  await sweep(env.DB);
  const [owner, keys, agents, viewers] = await env.DB.batch([
    env.DB.prepare("SELECT name FROM users WHERE role = 'owner'"),
    env.DB.prepare(
      "SELECT p.id, p.spki FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.role = 'owner'",
    ),
    env.DB.prepare(
      "SELECT id, name, state, created_at, (SELECT COUNT(*) FROM versions WHERE author = agents.name AND created_at >= agents.created_at) submitted FROM agents ORDER BY created_at",
    ),
    env.DB.prepare(
      "SELECT id, name, state, created_at FROM users WHERE role = 'viewer' ORDER BY created_at",
    ),
  ]);
  return {
    owner: {
      name: (owner!.results[0] as { name: string }).name,
      keys: keys!.results as People["owner"]["keys"],
    },
    agents: agents!.results as People["agents"],
    viewers: viewers!.results as People["viewers"],
  };
}
