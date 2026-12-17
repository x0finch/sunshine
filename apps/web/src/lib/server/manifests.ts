// Reads from the databases what the console shows about agent strategies. It only gathers:
// every hash is checked again in the browser (`review.ts`), and nothing here signs, approves
// or changes anything.
import type { Json } from "../json.ts";
import type { ReviewInput, StoredManifest, StrategyDetail } from "../review.ts";
import type { Lifecycle } from "../lifecycle.ts";
import type { Approval } from "../enable-row.ts";

/** What a person calls a strategy: its newest version's title, and that version's number. */
export interface StrategyName {
  name: string;
  newest: number;
  /** A data source: hosted code that only reads and reports. */
  source?: true;
}

/** What a human's pages may read; `service.ts` answers it from the databases. */
export interface Reads {
  strategies(): Promise<
    { id: string; kind: Json; approvedManifest?: Json; state?: Json; running?: Json }[]
  >;
  strategy(id: string): Promise<StrategyDetail | null>;
  manifest(hash: string): Promise<StoredManifest | null>;
  content(kind: "code_bundle", hash: string): Promise<Json | null>;
  enableRequests(): Promise<EngineEnableRequest[]>;
  names(): Promise<Record<string, StrategyName>>;
}

const HASH = /^[0-9a-f]{64}$/;
const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const MAX_LISTED = 50;

const valid = (hash: unknown): hash is string => typeof hash === "string" && HASH.test(hash);
const manifestOf = (r: Reads, hash: unknown) => (valid(hash) ? r.manifest(hash) : null);
const bundleOf = (r: Reads, hash: unknown) => (valid(hash) ? r.content("code_bundle", hash) : null);

interface Named {
  id?: unknown;
  code?: { hash?: unknown };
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
  const [bundle, approvedBundle] = await Promise.all([
    bundleOf(call, body.code?.hash),
    before.code?.hash === body.code?.hash ? null : bundleOf(call, before.code?.hash),
  ]);
  return { manifest, strategy, approved, bundle, approvedBundle };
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
  /** Whether it names the strategy's newest submitted version, the only one still open. */
  latest: boolean;
  /** Its version's number, v1 the first submitted; null when it is no version stored. */
  version: number | null;
  /** The strategy's newest version, which closes this one when it is another. */
  newest: { manifest: string; version: number } | null;
  /** What a person calls the strategy: its newest version's title, or its id. */
  name: string;
  /** The version runs now: the strategy is enabled with it. */
  live: boolean;
  rejected: boolean;
  /** The human signed an enable for it; null while nobody has. */
  approval: Approval | null;
  /** The strategy's state now, and whether its processes run; null when it is not listed. */
  state: Lifecycle | null;
  running: boolean;
}

export interface EngineEnableRequest {
  strategy: string;
  manifest: string;
  requestedBy: string;
  requestedAt: string;
  live: boolean;
  latest: boolean;
  rejected?: boolean;
  approval?: Approval | null;
  version: number | null;
  newest: { manifest: string; version: number } | null;
}

/**
 * Versions agents asked a human to look at, newest first, each once: those still waiting, and
 * those handled or closed since, which the list shows below them.
 */
export async function gatherEnableRequests(
  call: Reads,
  names: Record<string, string>,
): Promise<EnableRequestRow[]> {
  const [requests, strategies, known] = await Promise.all([
    call.enableRequests(),
    call.strategies(),
    call.names(),
  ]);
  const approved = new Map(
    strategies.map((s) => [
      s.id,
      typeof s.approvedManifest === "string" ? s.approvedManifest : null,
    ]),
  );
  const listed = new Map(strategies.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const asked = (requests ?? []).filter((r) => {
    const key = `${r.strategy} ${r.manifest}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return Promise.all(
    asked.slice(0, MAX_LISTED).map(async (r) => ({
      strategy: r.strategy,
      manifest: r.manifest,
      body: (await manifestOf(call, r.manifest))?.body ?? null,
      requestedBy: r.requestedBy,
      agentName: names[r.requestedBy] ?? null,
      requestedAt: r.requestedAt,
      approvedManifest: approved.get(r.strategy) ?? null,
      latest: r.latest,
      version: r.version,
      newest: r.newest,
      name: known[r.strategy]?.name ?? r.strategy,
      live: r.live,
      rejected: r.rejected === true,
      approval: r.approval ?? null,
      state: (listed.get(r.strategy)?.state as Lifecycle | undefined) ?? null,
      running: listed.get(r.strategy)?.running === true,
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
