// One line of the list of versions agents asked to have enabled. The code is shown only when
// the manifest the server sent hashes, here, to the hash the request names; the review page
// checks everything again before it offers the passkey.
import { itemHash } from "./item-hash";
import type { Json } from "./json";
import { hosted, readManifest } from "./manifest";
import { shortCode } from "./short-code";

export interface EnableRequest {
  strategy: string;
  manifest: string;
  body: Json;
  requestedBy: string;
  agentName: string | null;
  requestedAt: string;
  approvedManifest: string | null;
  /** Whether it is the strategy's latest request; an earlier one is overtaken. */
  latest: boolean;
}

export interface EnableRow {
  strategy: string;
  /** The manifest's title, as the agent wrote it; the strategy's id while it cannot be read. */
  title: string;
  hash: string;
  agent: string;
  mode: "hosted" | "remote" | null;
  /** The manifest's short code, the one the signer shows as 策略描述; null when unreadable. */
  code: string | null;
  state: "待审核" | "已过期" | "无法读取";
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
    return { ...base, mode: null, code: null, state: "无法读取" };
  const current = r.approvedManifest === r.manifest || r.latest;
  return {
    ...base,
    title: manifest.title,
    mode: hosted(manifest) ? "hosted" : "remote",
    code: shortCode(r.manifest),
    state: current ? "待审核" : "已过期",
  };
}
