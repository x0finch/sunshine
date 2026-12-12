// A human's decision over an agent strategy's manifest: put that version live, or take the
// live one off. An enable carries the whole manifest, so the signer and the supervisor each
// hash it themselves; the manifest hash here is always computed in this browser from the
// manifest shown. Format: contracts/schemas/registration.v2.schema.json.
import type { Env } from "./env";
import { itemHash } from "./item-hash";
import type { Manifest } from "./manifest";

export interface EnableV2 {
  id: string;
  body: {
    version: 2;
    type: "strategy_registration";
    action: "enable";
    strategy: string;
    env: Env;
    manifest: Manifest;
    item_public_key: string;
    nonce: string;
    expires_at: string;
  };
}

export interface DisableV2 {
  id: string;
  body: {
    version: 2;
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

export const tenMinutesFrom = (now: Date) =>
  new Date(now.getTime() + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * `env` is the human's choice on this page; nothing an agent sent reaches it, and the manifest
 * has no say in it.
 */
export async function buildEnableV2(
  manifest: Manifest,
  itemPublicKey: string | null,
  env: Env,
  fresh: Fresh = {},
): Promise<EnableV2> {
  if (itemPublicKey === null) throw new Error("进程管理器尚未生成该策略的订单签名密钥");
  const body: EnableV2["body"] = {
    version: 2,
    type: "strategy_registration",
    action: "enable",
    strategy: manifest.id,
    env,
    manifest,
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
export async function buildDisableV2(
  manifest: Manifest,
  liveHash: string | null,
  fresh: Fresh = {},
): Promise<DisableV2> {
  const hash = await itemHash(manifest);
  if (hash !== liveHash) throw new Error("所示策略描述不是已上线的版本");
  const body: DisableV2["body"] = {
    version: 2,
    type: "strategy_registration",
    action: "disable",
    strategy: manifest.id,
    manifest_hash: hash,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}
