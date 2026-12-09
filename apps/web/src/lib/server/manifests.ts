// Reads from the databases what the console shows about agent strategies. It only gathers:
// every hash is checked again in the browser (`review.ts`), and nothing here signs, approves
// or changes anything.
import type { Json } from "../json.ts";
import type { ReviewInput, RiskFile, StoredManifest, StrategyDetail } from "../review.ts";

/** What a human's pages may read; `service.ts` answers it from the databases. */
export interface Reads {
  strategies(): Promise<{ id: string; kind: Json; approvedManifest?: Json }[]>;
  strategy(id: string): Promise<StrategyDetail | null>;
  manifest(hash: string): Promise<StoredManifest | null>;
  content(kind: "code_bundle" | "settings", hash: string): Promise<Json | null>;
  riskFile(name: string): Promise<RiskFile | null>;
  enableRequests(): Promise<EngineEnableRequest[]>;
}

const HASH = /^[0-9a-f]{64}$/;
const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const RISK_FILE = /^risk(\.[a-z0-9_-]{1,48})?\.yaml$/;
const MAX_LISTED = 50;

const valid = (hash: unknown): hash is string => typeof hash === "string" && HASH.test(hash);
const manifestOf = (r: Reads, hash: unknown) => (valid(hash) ? r.manifest(hash) : null);
const contentOf = (r: Reads, kind: "code_bundle" | "settings", hash: unknown) =>
  valid(hash) ? r.content(kind, hash) : null;

interface Named {
  id?: unknown;
  mode?: unknown;
  code?: { hash?: unknown };
  settings_hash?: unknown;
  risk?: { name?: unknown };
}

/** Everything the review page needs for one manifest version; null when it is not stored. */
export async function gatherReview(call: Reads, hash: string): Promise<ReviewInput | null> {
  const manifest = await manifestOf(call, hash);
  if (manifest === null) return null;
  const body = (manifest.body ?? {}) as Named;
  if (typeof body.id !== "string" || !STRATEGY.test(body.id)) return null;
  const strategy = await call.strategy(body.id);
  if (strategy === null) return null;
  const last = strategy.approvedManifest;
  const approved = last !== null && last !== hash ? await manifestOf(call, last) : null;
  const before = (approved?.body ?? {}) as Named;
  const name = body.risk?.name;
  const [risk, bundle, settings, approvedBundle, approvedSettings] = await Promise.all([
    typeof name === "string" && RISK_FILE.test(name) ? call.riskFile(name) : null,
    contentOf(call, "code_bundle", body.code?.hash),
    contentOf(call, "settings", body.settings_hash),
    before.code?.hash === body.code?.hash
      ? null
      : contentOf(call, "code_bundle", before.code?.hash),
    before.settings_hash === body.settings_hash
      ? null
      : contentOf(call, "settings", before.settings_hash),
  ]);
  return { manifest, strategy, approved, risk, bundle, settings, approvedBundle, approvedSettings };
}

export interface EnableRequestRow {
  strategy: string;
  manifest: string;
  /** The manifest as stored, for the browser to hash; null when none is stored. */
  body: Json;
  requestedBy: string;
  agentName: string | null;
  requestedAt: string;
  /** The manifest the strategy list says is approved for the strategy now. */
  approvedManifest: string | null;
}

export interface EngineEnableRequest {
  strategy: string;
  manifest: string;
  requestedBy: string;
  requestedAt: string;
  live: boolean;
}

/** Versions agents asked a human to look at, newest first, without those already live. */
export async function gatherEnableRequests(
  call: Reads,
  names: Record<string, string>,
): Promise<EnableRequestRow[]> {
  const [requests, strategies] = await Promise.all([call.enableRequests(), call.strategies()]);
  const approved = new Map(
    strategies.map((s) => [
      s.id,
      typeof s.approvedManifest === "string" ? s.approvedManifest : null,
    ]),
  );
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
      body: (await manifestOf(call, r.manifest))?.body ?? null,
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
  /** The manifest the strategy list says is approved, as stored; the browser hashes it again. */
  approved: StoredManifest | null;
}

export async function gatherAgentStrategy(
  call: Reads,
  names: Record<string, string>,
  id: string,
): Promise<AgentStrategy | null> {
  if (!STRATEGY.test(id)) return null;
  const strategy = await call.strategy(id);
  if (strategy === null || strategy.kind !== "agent") return null;
  return {
    strategy,
    agentName: strategy.agent === null ? null : (names[strategy.agent] ?? null),
    approved: await manifestOf(call, strategy.approvedManifest),
  };
}

export async function gatherAgentStrategies(
  call: Reads,
  names: Record<string, string>,
): Promise<AgentStrategy[]> {
  const rows = await call.strategies();
  const found = await Promise.all(
    rows.filter((r) => r.kind === "agent").map((r) => gatherAgentStrategy(call, names, r.id)),
  );
  return found.filter((s) => s !== null);
}
