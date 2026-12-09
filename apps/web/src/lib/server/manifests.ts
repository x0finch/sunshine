// Reads from the engine's control API what the console shows about agent strategies. It only
// gathers: every hash is checked again in the browser (`review.ts`), and nothing here signs,
// approves or changes anything.
import type { Json } from "../json.ts";
import type { ReviewInput, RiskFile, StoredManifest, StrategyDetail } from "../review.ts";

export type Call = (path: string) => Promise<Response>;

const HASH = /^[0-9a-f]{64}$/;
const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const RISK_FILE = /^risk(\.[a-z0-9_-]{1,48})?\.yaml$/;
const MAX_LISTED = 50;

async function get<T>(call: Call, path: string): Promise<T | null> {
  const r = await call(path);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`engine answered ${r.status}`);
  return (await r.json()) as T;
}

const byHash = <T>(call: Call, kind: string, hash: unknown) =>
  typeof hash === "string" && HASH.test(hash) ? get<T>(call, `/v1/${kind}/${hash}`) : null;

interface Named {
  id?: unknown;
  mode?: unknown;
  code?: { hash?: unknown };
  settings_hash?: unknown;
  risk?: { name?: unknown };
}

/** Everything the review page needs for one manifest version; null when it is not stored. */
export async function gatherReview(call: Call, hash: string): Promise<ReviewInput | null> {
  const manifest = await byHash<StoredManifest>(call, "manifests", hash);
  if (manifest === null) return null;
  const body = (manifest.body ?? {}) as Named;
  if (typeof body.id !== "string" || !STRATEGY.test(body.id)) return null;
  const strategy = await get<StrategyDetail>(call, `/v1/strategies/${body.id}`);
  if (strategy === null) return null;
  const last = strategy.approvedManifest;
  const approved =
    last !== null && last !== hash ? await byHash<StoredManifest>(call, "manifests", last) : null;
  const before = (approved?.body ?? {}) as Named;
  const name = body.risk?.name;
  const [risk, bundle, settings, approvedBundle, approvedSettings] = await Promise.all([
    typeof name === "string" && RISK_FILE.test(name)
      ? get<RiskFile>(call, `/v1/risk-files/${name}`)
      : null,
    byHash<Json>(call, "code-bundles", body.code?.hash),
    byHash<Json>(call, "settings", body.settings_hash),
    before.code?.hash === body.code?.hash
      ? null
      : byHash<Json>(call, "code-bundles", before.code?.hash),
    before.settings_hash === body.settings_hash
      ? null
      : byHash<Json>(call, "settings", before.settings_hash),
  ]);
  return { manifest, strategy, approved, risk, bundle, settings, approvedBundle, approvedSettings };
}

export interface EnableRequestRow {
  strategy: string;
  manifest: string;
  /** The manifest as stored, for the browser to hash; null when the engine has none. */
  body: Json;
  requestedBy: string;
  agentName: string | null;
  requestedAt: string;
  /** The manifest the engine says is approved for the strategy now. */
  approvedManifest: string | null;
}

interface EngineEnableRequest {
  strategy: string;
  manifest: string;
  requestedBy: string;
  requestedAt: string;
  live: boolean;
}

/** Versions agents asked a human to look at, newest first, without those already live. */
export async function gatherEnableRequests(
  call: Call,
  names: Record<string, string>,
): Promise<EnableRequestRow[]> {
  const [requests, strategies] = await Promise.all([
    get<EngineEnableRequest[]>(call, "/v1/enable-requests"),
    get<{ id: string; approvedManifest?: string | null }[]>(call, "/v1/strategies"),
  ]);
  const approved = new Map((strategies ?? []).map((s) => [s.id, s.approvedManifest ?? null]));
  const seen = new Set<string>();
  const waiting = (requests ?? []).filter((r) => {
    const key = `${r.strategy} ${r.manifest}`;
    if (r.live || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return Promise.all(
    waiting.slice(0, MAX_LISTED).map(async (r) => ({
      strategy: r.strategy,
      manifest: r.manifest,
      body: (await byHash<StoredManifest>(call, "manifests", r.manifest))?.body ?? null,
      requestedBy: r.requestedBy,
      agentName: names[r.requestedBy] ?? null,
      requestedAt: r.requestedAt,
      approvedManifest: approved.get(r.strategy) ?? null,
    })),
  );
}

export interface AgentStrategy {
  strategy: StrategyDetail;
  agentName: string | null;
  /** The manifest the engine says is approved, as stored; the browser hashes it again. */
  approved: StoredManifest | null;
}

export async function gatherAgentStrategy(
  call: Call,
  names: Record<string, string>,
  id: string,
): Promise<AgentStrategy | null> {
  if (!STRATEGY.test(id)) return null;
  const strategy = await get<StrategyDetail>(call, `/v1/strategies/${id}`);
  if (strategy === null || strategy.kind !== "agent") return null;
  return {
    strategy,
    agentName: strategy.agent === null ? null : (names[strategy.agent] ?? null),
    approved: await byHash<StoredManifest>(call, "manifests", strategy.approvedManifest),
  };
}

export async function gatherAgentStrategies(
  call: Call,
  names: Record<string, string>,
): Promise<AgentStrategy[]> {
  const rows = (await get<{ id: string; kind: string }[]>(call, "/v1/strategies")) ?? [];
  const found = await Promise.all(
    rows.filter((r) => r.kind === "agent").map((r) => gatherAgentStrategy(call, names, r.id)),
  );
  return found.filter((s) => s !== null);
}
