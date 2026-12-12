// Everything the manifest approval page shows and may sign, checked in this browser. The
// server hands over content; each hash is recomputed here from that content and compared with
// the hash the manifest (or the address of the page) names. A reason in `blocked` means the
// page must not offer the passkey.
import { bundleDiff, settingsText, textDiff, type DiffLine, type FileDiff } from "./code-diff";
import type { Env } from "./env";
import { itemHash } from "./item-hash";
import type { StrategyState } from "./strategy-state";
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
  /** Where it trades, as its last enable chose; demo before any did. */
  env?: Env;
  /** Whether its host last reported holding a position. */
  holds?: boolean;
  /** Derived by the server from the databases (strategy-state.ts). */
  state: StrategyState;
  versions: {
    hash: string;
    approved: boolean;
    submittedAt: string;
    /** When the human rejected the version on the approvals page, and why if they said. */
    rejected?: { at: string; reason: string | null } | null;
  }[];
  /** Read slot to its key's fingerprint, null while the slot waits for a key. */
  readKeys: Record<string, string | null>;
  /** Trade slots the signer applied a key for, as its receipts say. */
  tradeKeys: string[];
  /** Read slot to why its last key was refused, when it was refused after the stored one. */
  readKeyRefusals?: Record<string, string>;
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
    blocked.push("策略描述的内容与本页地址中的哈希不符。");

  const s = input.strategy;
  if (s.id !== manifest.id || s.kind !== "agent")
    blocked.push("这份策略描述不属于引擎所指的策略。");
  if (s.subaccount !== manifest.subaccount)
    blocked.push("策略描述中的子账户与该策略的子账户不一致。");
  if (s.itemPublicKey === null) blocked.push("进程管理器尚未生成该策略的订单签名密钥。");

  const isApproved = s.approvedManifest === hash;
  let approved: Manifest | null = null;
  if (!isApproved && s.approvedManifest !== null) {
    approved = input.approved === null ? null : readManifest(input.approved.body);
    if (approved === null || (await itemHash(approved)) !== s.approvedManifest) {
      approved = null;
      blocked.push("已批准版本未通过核对，无法显示差异。");
    }
  }
  if (!isApproved && manifest.previous !== s.approvedManifest)
    blocked.push(
      s.approvedManifest === null
        ? "已过期：它声明替换某个版本，但尚无已批准版本。"
        : "已过期：它不是基于当前已批准版本。",
    );
  if (isApproved && s.enabled) blocked.push("该版本已批准并已上线。");

  let risk: RiskLine[] | null = null;
  if (
    input.risk === null ||
    input.risk.name !== manifest.risk.name ||
    (await textHash(input.risk.text)) !== manifest.risk.hash
  )
    blocked.push(`本次发布中的风控文件 ${manifest.risk.name} 与策略描述指定的不一致。`);
  else {
    risk = riskLines(input.risk.text);
    if (risk === null) blocked.push(`风控文件 ${manifest.risk.name} 无法读取。`);
  }

  let fileDiffs: FileDiff[] | null = null;
  let settings: Review["settings"] = null;
  if (manifest.mode === "hosted") {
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
      fileDiffs = bundleDiff(now, before);
    }
    if ((await hashOf(input.settings)) !== manifest.settings_hash)
      blocked.push("参数与策略描述指定的哈希不符。");
    else {
      const text = settingsText(input.settings);
      let diff: DiffLine[] | null = null;
      if (approved?.settings_hash !== undefined) {
        if (approved.settings_hash === manifest.settings_hash) diff = [];
        else if ((await hashOf(input.approvedSettings)) === approved.settings_hash)
          diff = textDiff(settingsText(input.approvedSettings), text);
        else blocked.push("已批准的参数未通过核对，无法显示差异。");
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
