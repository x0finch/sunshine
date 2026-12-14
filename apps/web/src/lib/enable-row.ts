// One line of the list of versions agents asked to have enabled. The title is shown only when
// the manifest the server sent hashes, here, to the hash the request names; the review page
// checks everything again before it offers the passkey.
import { itemHash } from "./item-hash";
import type { Json } from "./json";
import { hosted, readManifest } from "./manifest";
import type { StrategyState } from "./strategy-state";

/** What the signer said of the latest enable a human signed for a version; null while silent. */
export interface Approval {
  decision: { status: string; detail?: string; hold_ends?: string } | null;
}

export interface EnableRequest {
  strategy: string;
  manifest: string;
  body: Json;
  requestedBy: string;
  agentName: string | null;
  requestedAt: string;
  approvedManifest: string | null;
  /** Whether it names the strategy's newest submitted version; an older one is overtaken. */
  latest: boolean;
  /** Its version's number, v1 the first submitted. */
  version: number | null;
  /** The strategy's newest version. */
  newest: { manifest: string; version: number } | null;
  /** What a person calls the strategy. */
  name: string;
  /** The version runs now. */
  live: boolean;
  /** A human rejected the version. */
  rejected: boolean;
  /** The human signed an enable for it; null while nobody has. */
  approval?: Approval | null;
  /** The strategy's state now, and whether its processes run. */
  state: StrategyState | null;
  running: boolean;
}

export interface EnableRow {
  strategy: string;
  /** The manifest's title, as the agent wrote it; the strategy's id while it cannot be read. */
  title: string;
  hash: string;
  agent: string;
  mode: "hosted" | "remote" | null;
  state: "待审核" | "已过期" | "已上线" | "已拒绝" | "无法读取";
}

export const agentLabel = (name: string | null) => name ?? "未知 Agent";

export async function enableRow(r: EnableRequest): Promise<EnableRow> {
  const base = {
    strategy: r.strategy,
    title: r.strategy,
    hash: r.manifest,
    agent: agentLabel(r.agentName),
  };
  const manifest = readManifest(r.body);
  if (manifest === null || manifest.id !== r.strategy || (await itemHash(manifest)) !== r.manifest)
    return { ...base, mode: null, state: "无法读取" };
  const current = r.latest;
  return {
    ...base,
    title: manifest.title,
    mode: hosted(manifest) ? "hosted" : "remote",
    state: r.rejected ? "已拒绝" : r.live ? "已上线" : current ? "待审核" : "已过期",
  };
}
