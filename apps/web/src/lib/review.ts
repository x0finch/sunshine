// Everything the manifest approval page shows and may sign, checked in this browser. The
// server hands over content; each hash is recomputed here from that content and compared with
// the hash the manifest (or the address of the page) names. A reason in `blocked` means the
// page must not offer the passkey.
import { bundleDiff, type FileDiff } from "./code-diff";
import type { Env } from "./env";
import { itemHash } from "./item-hash";
import type { Decision } from "./approval-state";
import type { Lifecycle } from "./lifecycle";
import type { Json } from "./json";
import {
  hostsOf,
  isSource,
  kindOf,
  manifestChanges,
  readAnyManifest,
  type AnyManifest,
  type Change,
} from "./manifest";

export interface StoredManifest {
  hash: string;
  strategy: string;
  body: Json;
  submittedBy: string;
  submittedAt: string;
}

export interface StrategyDetail {
  id: string;
  /** What a person calls it: its newest version's title, or its id. */
  name?: string;
  kind: string;
  agent: string | null;
  /** A data source: hosted code that only reads and reports, enabled by a source enable. */
  source?: boolean;
  /** A strategy registered with a retired manifest format: listed, never run again. */
  legacy?: boolean;
  approvedManifest: string | null;
  itemPublicKey: string | null;
  enabled: boolean;
  running: boolean;
  /** Where it trades, as its last enable chose; demo before any did. */
  env?: Env;
  /** The subaccount its last enable's two keys belong to. */
  subaccountUid?: string | null;
  /** The two keys its last enable chose. */
  keys?: { trade: string; read: string } | null;
  /** A data source's one key, when its manifest asks for one. */
  readKey?: string | null;
  /** Whether its host last reported holding a position. */
  holds?: boolean;
  /** What runs of it, as the supervisor stored it (lifecycle.ts). */
  state: Lifecycle;
  /** A version its agent asked for waits for a human's approval. */
  asked?: boolean;
  /** Its latest passkey-signed decision, and what the signer said of it. */
  registration?: {
    action: "enable" | "disable";
    manifest: string;
    submittedAt: string;
    decision: Decision | null;
    env: Env | null;
    keys: { trade: string; read: string } | null;
    /** A data source's enable: the read-only key it names, and its id, which an undo names. */
    readKey?: string | null;
    request?: string;
  } | null;
  /** In the order they were submitted: v1 first. */
  versions: {
    hash: string;
    submittedBy?: string;
    /** Whether the version carries code, to run on the service. */
    hosted?: boolean;
    approved: boolean;
    submittedAt: string;
    /** When the human rejected the version on the approvals page, and why if they said. */
    rejected?: { at: string; reason: string | null } | null;
  }[];
}

/** A version as a person reads it: "v3", its place in the strategy's submissions. */
export function versionLabel(s: Pick<StrategyDetail, "versions">, hash: string): string {
  const at = s.versions.findIndex((v) => v.hash === hash);
  return at === -1 ? "未知版本" : `v${at + 1}`;
}

/** What the server gave for one manifest version; nothing in it is trusted as it comes. */
export interface ReviewInput {
  manifest: StoredManifest;
  strategy: StrategyDetail;
  /** The manifest the engine says was last approved, when it is another version. */
  approved: StoredManifest | null;
  bundle: Json;
  approvedBundle: Json;
}

export interface Review {
  /** The manifest hash computed here; the passkey signs a registration that carries it. */
  hash: string;
  manifest: AnyManifest;
  /** Why signing is not offered; empty when it may be. */
  blocked: string[];
  /** The version is the one already approved (it may be put live again after a disable). */
  isApproved: boolean;
  /** Null for a strategy's first version or for the approved version itself. */
  changes: Change[] | null;
  files: FileDiff[] | null;
  /**
   * The hosts the code may send data to besides the venue; `added` when the approved version
   * did not declare it.
   */
  hosts: { name: string; added: boolean }[];
  /** The version's number, v1 the first submitted; null when the strategy does not list it. */
  version: number | null;
  /** The next version of the same strategy, which closed this one: it can only be read. */
  overtakenBy: { hash: string; version: number } | null;
  /** The version this one replaces, the one submitted just before it. */
  replaces: { hash: string; version: number } | null;
}

const HASH = /^[0-9a-f]{64}$/;

/** The file the entry (`module:Class`) names, put first: where a reviewer starts reading. */
function entryFirst(diffs: FileDiff[], entry: string): FileDiff[] {
  const module = entry.split(":")[0]!.replaceAll(".", "/");
  const first = [`${module}.py`, `${module}/__init__.py`];
  const rank = (d: FileDiff) => (first.includes(d.path) ? 0 : 1);
  return [...diffs].sort((a, b) => rank(a) - rank(b));
}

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
  const manifest = readAnyManifest(input.manifest.body);
  if (manifest === null) return null;
  const noun = kindOf(manifest);
  const blocked: string[] = [];
  const hash = await itemHash(manifest);
  if (!HASH.test(pageHash) || hash !== pageHash || input.manifest.hash !== hash)
    blocked.push("策略描述的内容与本页地址中的哈希不符。");

  const s = input.strategy;
  if (s.id !== manifest.id || s.kind !== "agent" || (s.source === true) !== isSource(manifest))
    blocked.push(`这份策略描述不属于引擎所指的${noun}。`);
  if (s.legacy === true) blocked.push("该策略使用旧版策略描述，已停用。");
  // A data source signs no order, so it has no order key to wait for.
  if (!isSource(manifest) && s.itemPublicKey === null)
    blocked.push("进程管理器尚未生成该策略的订单签名密钥。");

  // Numbered in the order they were submitted. A newer version closes this one, whatever was
  // approved before: the supervisor enables only a strategy's newest version.
  const order = s.versions.map((v) => v.hash);
  const at = order.indexOf(hash);
  const version = at === -1 ? null : at + 1;
  // The version submitted right after it closed it.
  const overtakenBy =
    at !== -1 && at < order.length - 1 ? { hash: order[at + 1]!, version: at + 2 } : null;
  const replaces = at > 0 ? { hash: order[at - 1]!, version: at } : null;
  if (overtakenBy !== null) blocked.push(`已被 v${overtakenBy.version} 取代，只能查看。`);

  const isApproved = s.approvedManifest === hash;
  let approved: AnyManifest | null = null;
  if (!isApproved && s.approvedManifest !== null) {
    approved = input.approved === null ? null : readAnyManifest(input.approved.body);
    if (approved === null || (await itemHash(approved)) !== s.approvedManifest) {
      approved = null;
      blocked.push("已批准版本未通过核对，无法显示差异。");
    }
  }
  if (isApproved && s.enabled) blocked.push("该版本已批准并已上线。");

  let fileDiffs: FileDiff[] | null = null;
  if (manifest.code !== undefined) {
    const now = files(input.bundle);
    if (now === null || (await hashOf(input.bundle)) !== manifest.code?.hash)
      blocked.push("策略代码与策略描述指定的哈希不符。");
    else {
      let before: Record<string, string> | null = null;
      if (approved?.code !== undefined && approved.code.hash !== manifest.code.hash) {
        before = files(input.approvedBundle);
        if (before === null || (await hashOf(input.approvedBundle)) !== approved.code.hash) {
          before = null;
          blocked.push("已批准的策略代码未通过核对，无法显示差异。");
        }
      } else if (approved?.code !== undefined) before = now;
      fileDiffs = entryFirst(bundleDiff(now, before), manifest.code.entry);
    }
  }

  return {
    hash,
    manifest,
    blocked,
    isApproved,
    changes: approved === null ? null : manifestChanges(manifest, approved),
    files: fileDiffs,
    hosts: hostsOf(manifest).map((name) => ({
      name,
      added: approved !== null && !hostsOf(approved).includes(name),
    })),
    version,
    overtakenBy,
    replaces,
  };
}
