// One line of the list of versions agents asked to have enabled. The code is shown only when
// the manifest the server sent hashes, here, to the hash the request names; the review page
// checks everything again before it offers the passkey.
import { itemHash } from "./item-hash";
import type { Json } from "./json";
import { readManifest } from "./manifest";
import { shortCode } from "./short-code";

export interface EnableRequest {
  strategy: string;
  manifest: string;
  body: Json;
  requestedBy: string;
  agentName: string | null;
  requestedAt: string;
  approvedManifest: string | null;
}

export interface EnableRow {
  strategy: string;
  hash: string;
  agent: string;
  mode: "hosted" | "remote" | null;
  /** The manifest's short code, the one the signer shows as 描述文件; null when unreadable. */
  code: string | null;
  state: "Waiting for review" | "Stale" | "Cannot be read";
}

export const agentLabel = (name: string | null) => name ?? "Unknown agent";

export async function enableRow(r: EnableRequest): Promise<EnableRow> {
  const base = { strategy: r.strategy, hash: r.manifest, agent: agentLabel(r.agentName) };
  const manifest = readManifest(r.body);
  if (manifest === null || manifest.id !== r.strategy || (await itemHash(manifest)) !== r.manifest)
    return { ...base, mode: null, code: null, state: "Cannot be read" };
  const current = r.approvedManifest === r.manifest || manifest.previous === r.approvedManifest;
  return {
    ...base,
    mode: manifest.mode,
    code: shortCode(r.manifest),
    state: current ? "Waiting for review" : "Stale",
  };
}
