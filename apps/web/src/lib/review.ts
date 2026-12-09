// Everything the manifest approval page shows and may sign, checked in this browser. The
// server hands over content; each hash is recomputed here from that content and compared with
// the hash the manifest (or the address of the page) names. A reason in `blocked` means the
// page must not offer the passkey.
import { bundleDiff, settingsText, textDiff, type DiffLine, type FileDiff } from "./code-diff";
import { itemHash } from "./item-hash";
import type { Json } from "./json";
import { manifestChanges, readManifest, type Change, type Manifest } from "./manifest";
import { riskLines, textHash, type RiskLine } from "./risk-file";
import { shortCode } from "./short-code";

export interface StoredManifest {
  hash: string;
  strategy: string;
  body: Json;
  submittedBy: string;
  submittedAt: string;
}

export interface StrategyDetail {
  id: string;
  kind: string;
  agent: string | null;
  subaccount: string;
  approvedManifest: string | null;
  itemPublicKey: string | null;
  enabled: boolean;
  running: boolean;
  versions: { hash: string; approved: boolean; submittedAt: string }[];
  /** Read slot to its key's fingerprint, null while the slot waits for a key. */
  readKeys: Record<string, string | null>;
}

export interface RiskFile {
  name: string;
  hash: string;
  text: string;
}

/** What the server gave for one manifest version; nothing in it is trusted as it comes. */
export interface ReviewInput {
  manifest: StoredManifest;
  strategy: StrategyDetail;
  /** The manifest the engine says was last approved, when it is another version. */
  approved: StoredManifest | null;
  risk: RiskFile | null;
  bundle: Json;
  settings: Json;
  approvedBundle: Json;
  approvedSettings: Json;
}

export interface Review {
  /** The manifest hash computed here; the passkey signs a registration that carries it. */
  hash: string;
  manifest: Manifest;
  /** Why signing is not offered; empty when it may be. */
  blocked: string[];
  /** The version is the one already approved (it may be put live again after a disable). */
  isApproved: boolean;
  /** Null for a strategy's first version or for the approved version itself. */
  changes: Change[] | null;
  risk: RiskLine[] | null;
  files: FileDiff[] | null;
  settings: { text: string; diff: DiffLine[] | null } | null;
  codes: { manifest: string; code: string | null };
}

const HASH = /^[0-9a-f]{64}$/;

const files = (bundle: unknown): Record<string, string> | null => {
  const f = (bundle as { files?: unknown } | null)?.files;
  if (f === null || typeof f !== "object") return null;
  return Object.values(f).every((v) => typeof v === "string")
    ? (f as Record<string, string>)
    : null;
};

async function hashOf(value: unknown): Promise<string | null> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return itemHash(value as Record<string, unknown>);
}

/** Null when the content is not a manifest at all; then there is nothing to show. */
export async function review(pageHash: string, input: ReviewInput): Promise<Review | null> {
  const manifest = readManifest(input.manifest.body);
  if (manifest === null) return null;
  const blocked: string[] = [];
  const hash = await itemHash(manifest);
  if (!HASH.test(pageHash) || hash !== pageHash || input.manifest.hash !== hash)
    blocked.push("The manifest shown does not have the hash this page was opened for.");

  const s = input.strategy;
  if (s.id !== manifest.id || s.kind !== "agent")
    blocked.push("The manifest belongs to another strategy than the one the engine named.");
  if (s.subaccount !== manifest.subaccount)
    blocked.push("The manifest's subaccount is not the strategy's.");
  if (s.itemPublicKey === null)
    blocked.push("The supervisor has not made this strategy's item key yet. Reload in a moment.");

  const isApproved = s.approvedManifest === hash;
  let approved: Manifest | null = null;
  if (!isApproved && s.approvedManifest !== null) {
    approved = input.approved === null ? null : readManifest(input.approved.body);
    if (approved === null || (await itemHash(approved)) !== s.approvedManifest) {
      approved = null;
      blocked.push("The approved version could not be checked, so no difference can be shown.");
    }
  }
  if (!isApproved && manifest.previous !== s.approvedManifest)
    blocked.push(
      s.approvedManifest === null
        ? "Stale: this version says it replaces another one, but none was approved."
        : "Stale: this version does not replace the version approved now. The agent must submit it again on top of the approved one.",
    );
  if (isApproved && s.enabled) blocked.push("This version is already approved and live.");

  let risk: RiskLine[] | null = null;
  if (
    input.risk === null ||
    input.risk.name !== manifest.risk.name ||
    (await textHash(input.risk.text)) !== manifest.risk.hash
  )
    blocked.push(
      `The risk file ${manifest.risk.name} in this release is not the one the manifest names.`,
    );
  else {
    risk = riskLines(input.risk.text);
    if (risk === null) blocked.push(`The risk file ${manifest.risk.name} could not be read.`);
  }

  let fileDiffs: FileDiff[] | null = null;
  let settings: Review["settings"] = null;
  if (manifest.mode === "hosted") {
    const now = files(input.bundle);
    if (now === null || (await hashOf(input.bundle)) !== manifest.code?.hash)
      blocked.push("The code shown does not have the hash the manifest names.");
    else {
      let before: Record<string, string> | null = null;
      if (approved?.code !== undefined && approved.code.hash !== manifest.code.hash) {
        before = files(input.approvedBundle);
        if (before === null || (await hashOf(input.approvedBundle)) !== approved.code.hash) {
          before = null;
          blocked.push("The approved code could not be checked, so no difference can be shown.");
        }
      } else if (approved?.code !== undefined) before = now;
      fileDiffs = bundleDiff(now, before);
    }
    if ((await hashOf(input.settings)) !== manifest.settings_hash)
      blocked.push("The settings shown do not have the hash the manifest names.");
    else {
      const text = settingsText(input.settings);
      let diff: DiffLine[] | null = null;
      if (approved?.settings_hash !== undefined) {
        if (approved.settings_hash === manifest.settings_hash) diff = [];
        else if ((await hashOf(input.approvedSettings)) === approved.settings_hash)
          diff = textDiff(settingsText(input.approvedSettings), text);
        else
          blocked.push(
            "The approved settings could not be checked, so no difference can be shown.",
          );
      }
      settings = { text, diff };
    }
  }

  return {
    hash,
    manifest,
    blocked,
    isApproved,
    changes: approved === null ? null : manifestChanges(manifest, approved),
    risk,
    files: fileDiffs,
    settings,
    codes: {
      manifest: shortCode(hash),
      code: manifest.code === undefined ? null : shortCode(manifest.code.hash),
    },
  };
}
