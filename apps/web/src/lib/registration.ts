// A human's decision over an agent strategy's manifest: put that version live, or take the
// live one off. An enable carries the whole manifest, so the signer and the supervisor each
// hash it themselves; the manifest hash here is always computed in this browser from the
// manifest shown. It also names where the orders go and the strategy's two library keys, both
// of one subaccount. Format: contracts/schemas/registration.v3.schema.json.
import type { Env } from "./env";
import { itemHash } from "./item-hash";
import { isSource, type AnyManifest, type Manifest } from "./manifest";

export interface Enable {
  id: string;
  body: {
    version: 3;
    type: "strategy_registration";
    action: "enable";
    strategy: string;
    env: Env;
    manifest: Manifest;
    keys: { trade: string; read: string };
    subaccount_uid: string;
    item_public_key: string;
    nonce: string;
    expires_at: string;
  };
}

export interface Disable {
  id: string;
  body: {
    version: 3;
    type: "strategy_registration";
    action: "disable";
    strategy: string;
    manifest_hash: string;
    nonce: string;
    expires_at: string;
  };
}

/** The clock and the randomness, given by a test and by nothing else. */
export interface Fresh {
  now?: Date;
  nonce?: string;
}

export function freshNonce(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** How long a human's signature on a request counts. */
export const SIGNED_FOR_MS = 10 * 60_000;

export const tenMinutesFrom = (now: Date) =>
  new Date(now.getTime() + SIGNED_FOR_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The two library keys an enable names, as their holders reported them. */
export interface EnableKeys {
  trade: { keyId: string; uid: string | null };
  read: { keyId: string; uid: string | null };
}

/**
 * `env` and the keys are the human's choice on this page; nothing an agent sent reaches them,
 * and the manifest has no say in them. Not built unless both keys are of one subaccount.
 */
export async function buildEnable(
  manifest: AnyManifest,
  itemPublicKey: string | null,
  env: Env,
  keys: EnableKeys,
  fresh: Fresh = {},
): Promise<Enable> {
  // A registration carries a strategy's manifest only; a data source has an enable of its own.
  if (isSource(manifest)) throw new Error("数据源不能按策略启用");
  if (itemPublicKey === null) throw new Error("进程管理器尚未生成该策略的订单签名密钥");
  const uid = keys.trade.uid;
  if (uid === null || keys.read.uid !== uid) throw new Error("两把密钥须属于同一个子账户");
  if (keys.trade.keyId === keys.read.keyId) throw new Error("交易密钥与只读密钥须是两把密钥");
  const body: Enable["body"] = {
    version: 3,
    type: "strategy_registration",
    action: "enable",
    strategy: manifest.id,
    env,
    manifest,
    keys: { trade: keys.trade.keyId, read: keys.read.keyId },
    subaccount_uid: uid,
    item_public_key: itemPublicKey,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

/**
 * Takes the live manifest off. `liveHash` is what the engine says is live; the disable names
 * the hash of `manifest` as computed here, and is not built when the two differ.
 */
export async function buildDisable(
  manifest: Manifest,
  liveHash: string | null,
  fresh: Fresh = {},
): Promise<Disable> {
  const hash = await itemHash(manifest);
  if (hash !== liveHash) throw new Error("所示策略描述不是已上线的版本");
  const body: Disable["body"] = {
    version: 3,
    type: "strategy_registration",
    action: "disable",
    strategy: manifest.id,
    manifest_hash: hash,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}
