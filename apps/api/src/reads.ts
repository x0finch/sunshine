import type {
  EngineRecord,
  LogLine,
  NoticeRecord,
  OrderRecord,
  StrategyRecord,
  Transition,
  VersionRecord,
} from "@sunshine/shared/records";
import type { Manifest, PageSpec } from "@sunshine/shared/package";
import { DAY, iso, Refusal, type Env } from "./env.ts";
import { sweep } from "./state.ts";

const VERSION =
  "id, package, type, n, state, hash, author, base, note, created_at, blocked, dropped, result";
type VersionRow = Omit<VersionRecord, "dropped"> & { dropped: string; type: string };
const version = (r: VersionRow): VersionRecord & { type: string } => ({
  ...r,
  dropped: JSON.parse(r.dropped) as string[],
});
const data = <T>(rows: { data: string }[]): T[] => rows.map((r) => JSON.parse(r.data) as T);
const OPEN = "('waiting', 'recorded', 'sent', 'checking', 'resign')";

export interface Board {
  link: { state: string; last_seen: string };
  engine: EngineRecord | null;
  strategies: StrategyRecord[];
  orders: OrderRecord[];
  versions: (VersionRecord & { type: string })[];
  sparks: Record<string, number[]>;
}
export async function board(env: Env): Promise<Board> {
  await sweep(env.DB);
  const db = env.DB;
  const [link, engine, strategies, orders, versions, sparks] = await db.batch([
    db.prepare("SELECT state, last_seen FROM engine_link"),
    db.prepare("SELECT data FROM records WHERE kind = 'engine'"),
    db.prepare("SELECT data FROM records WHERE kind = 'strategy' ORDER BY id"),
    db.prepare(`SELECT data FROM records WHERE kind = 'order' AND state IN ${OPEN} ORDER BY at`),
    db.prepare(
      `SELECT ${VERSION} FROM versions WHERE state IN ('submitted', 'demo') ORDER BY seq DESC LIMIT 50`,
    ),
    // One point a day of the metric named pnl, for the line beside a strategy's name.
    db
      .prepare(
        "SELECT strategy, substr(at, 1, 10) day, value, MAX(at) FROM metrics WHERE name = 'pnl' AND at > ? GROUP BY 1, 2 ORDER BY 1, 2",
      )
      .bind(iso(Date.now() - 30 * DAY)),
  ]);
  const lines: Record<string, number[]> = {};
  for (const p of sparks!.results as { strategy: string; value: number }[])
    (lines[p.strategy] ??= []).push(p.value);
  return {
    link: link!.results[0] as Board["link"],
    engine: data<EngineRecord>(engine!.results as { data: string }[])[0] ?? null,
    strategies: data(strategies!.results as { data: string }[]),
    orders: data(orders!.results as { data: string }[]),
    versions: (versions!.results as VersionRow[]).map(version),
    sparks: lines,
  };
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

export async function order(
  env: Env,
  id: string,
): Promise<{ order: OrderRecord; steps: Transition[]; seal_key: string; now: string }> {
  const [o, s, e] = await env.DB.batch([
    env.DB.prepare("SELECT data FROM records WHERE kind = 'order' AND id = ?").bind(id),
    steps(env, "order", id),
    env.DB.prepare("SELECT data ->> '$.seal_key' AS k FROM records WHERE kind = 'engine'"),
  ]);
  const found = data<OrderRecord>(o!.results as { data: string }[])[0];
  if (found === undefined) throw new Refusal(404, "没有这张订单");
  return {
    order: found,
    steps: s!.results as Transition[],
    seal_key: (e!.results[0] as { k: string } | undefined)?.k ?? "",
    now: iso(),
  };
}

const VERSION_ROW = (env: Env, where: string, ...values: unknown[]) =>
  env.DB.prepare(`SELECT ${VERSION} FROM versions WHERE ${where}`).bind(...values);
const parse = (files: string) => {
  const f = JSON.parse(files) as Record<string, string>;
  return {
    files: f,
    manifest: JSON.parse(f["manifest.json"]!) as Manifest,
    page: f["ui.json"] ? (JSON.parse(f["ui.json"]) as PageSpec) : null,
  };
};

export interface Series {
  at: string[];
  value: number[];
}
export interface StrategyPage {
  strategy: StrategyRecord | null;
  manifest: Manifest | null;
  page: PageSpec | null;
  metrics: Record<string, Series>;
  versions: (VersionRecord & { type: string })[];
  steps: Transition[];
  switches: { at: string; version: string }[];
  params: { at: string; name: string; value: unknown }[];
}
/** `days` of each metric in at most 300 points: the last value of each equal stretch of time. */
export async function strategy(env: Env, id: string, days: number): Promise<StrategyPage> {
  await sweep(env.DB);
  const db = env.DB;
  const [s, metrics, versions, history, switched, params] = await db.batch([
    db.prepare("SELECT data FROM records WHERE kind = 'strategy' AND id = ?").bind(id),
    db
      .prepare(
        `SELECT name, MAX(at) at, value FROM metrics WHERE strategy = ?1 AND at > ?2
         GROUP BY name, CAST(unixepoch(at) / ?3 AS INTEGER) ORDER BY name, at`,
      )
      .bind(id, iso(Date.now() - days * DAY), Math.ceil((days * 86_400) / 300)),
    VERSION_ROW(env, "package = ? ORDER BY n DESC LIMIT 100", id),
    steps(env, "strategy_run", id),
    db
      .prepare(
        "SELECT at, id AS version FROM transitions WHERE machine = 'package_version' AND to_state = 'current' AND id LIKE ? || '@%' ORDER BY at",
      )
      .bind(id),
    db
      .prepare(
        `SELECT created_at at, request ->> '$.name' name, request -> '$.value' value FROM requests
         WHERE kind = 'command' AND target = ? AND state = 'applied' AND request -> '$.value' != 'null' ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(id),
  ]);
  const rows = (versions!.results as VersionRow[]).map(version);
  if (rows.length === 0) throw new Refusal(404, "没有这个策略");
  const shown = rows.find((v) => v.state === "current") ?? rows[0]!;
  const files = parse(
    (await db
      .prepare("SELECT files FROM versions WHERE id = ?")
      .bind(shown.id)
      .first<string>("files"))!,
  );
  const series: Record<string, Series> = {};
  for (const m of metrics!.results as { name: string; at: string; value: number }[]) {
    const to = (series[m.name] ??= { at: [], value: [] });
    to.at.push(m.at);
    to.value.push(m.value);
  }
  return {
    strategy: data<StrategyRecord>(s!.results as { data: string }[])[0] ?? null,
    manifest: files.manifest,
    page: files.page,
    metrics: series,
    versions: rows,
    steps: history!.results as Transition[],
    switches: switched!.results as StrategyPage["switches"],
    params: (params!.results as { at: string; name: string; value: string }[]).map((p) => ({
      ...p,
      value: JSON.parse(p.value) as unknown,
    })),
  };
}

export interface VersionPage {
  version: VersionRecord & { type: string };
  files: Record<string, string>;
  against: { id: string; files: Record<string, string> } | null;
  steps: Transition[];
}
/** A version beside the one now running: what a reviewer decides on is that difference. */
export async function versionPage(env: Env, id: string): Promise<VersionPage> {
  const v = await VERSION_ROW(env, "id = ?", id).first<VersionRow>();
  if (v === null) throw new Refusal(404, "没有这个版本");
  const files = async (which: string) =>
    JSON.parse(
      (await env.DB.prepare("SELECT files FROM versions WHERE id = ?")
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

export const notices = async (env: Env): Promise<NoticeRecord[]> =>
  data(
    (
      await env.DB.prepare(
        "SELECT data FROM records WHERE kind = 'notice' ORDER BY at DESC LIMIT 100",
      ).all<{ data: string }>()
    ).results,
  );

export const logs = async (env: Env, strategy: string): Promise<LogLine[]> =>
  (
    await env.DB.prepare(
      "SELECT strategy, version, at, level, text FROM logs WHERE strategy = ? ORDER BY rev DESC LIMIT 200",
    )
      .bind(strategy)
      .all<LogLine>()
  ).results;

export interface People {
  owner: { name: string; keys: { id: string; spki: string }[] };
  agents: { id: string; name: string; state: string; created_at: string; submitted: number }[];
  viewers: { id: string; name: string; state: string; created_at: string }[];
}
export async function people(env: Env): Promise<People> {
  await sweep(env.DB);
  const [owner, keys, agents, viewers] = await env.DB.batch([
    env.DB.prepare("SELECT name FROM users WHERE role = 'owner'"),
    env.DB.prepare(
      "SELECT p.id, p.spki FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.role = 'owner'",
    ),
    env.DB.prepare(
      "SELECT id, name, state, created_at, (SELECT COUNT(*) FROM versions WHERE author = agents.name) submitted FROM agents ORDER BY created_at",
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
