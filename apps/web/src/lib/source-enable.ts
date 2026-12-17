// A human's decision to run a data source or take it off, built and hashed in this browser
// before the passkey signs its id (contracts/schemas/source_enable.schema.json). A source only
// reads and reports, so the signing machine takes no part: the supervisor verifies the passkey,
// holds the request for undo, then starts or stops the source. An enable names the manifest by
// the hash computed here from the manifest shown, where it reads, and a read-only key exactly
// when the manifest asks for one. It never names a trade key.
import type { Env } from "./env";
import { itemHash } from "./item-hash";
import { enableChoice, type LibraryKey } from "./library";
import type { SourceManifest } from "./manifest";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration";

type Envelope = {
  version: 1;
  type: "source_enable";
  strategy: string;
  manifest_hash: string;
  nonce: string;
  expires_at: string;
};

export interface SourceEnable {
  id: string;
  body: Envelope & { action: "enable"; env: Env; read_key?: string; subaccount_uid?: string };
}

export interface SourceDisable {
  id: string;
  body: Envelope & { action: "disable" };
}

/**
 * The read-only keys an enable of `source` on `env` may name: stored, reported for that
 * environment, and serving no other hosted code. Whether a strategy trades the key's subaccount
 * does not matter: a source only reads it.
 */
export const sourceReadKeys = (source: string, env: Env, library: LibraryKey[]): LibraryKey[] =>
  enableChoice(source, env, library).read;

/** `env` and the key are the human's choice on the enable page; the manifest only says whether
 * there is a key to choose. */
export async function buildSourceEnable(
  manifest: SourceManifest,
  env: Env,
  key: { keyId: string; uid: string | null } | null,
  fresh: Fresh = {},
): Promise<SourceEnable> {
  const asks = manifest.read_key === true;
  if (asks && key === null) throw new Error("这个数据源须选一把只读密钥");
  if (!asks && key !== null) throw new Error("这个数据源不持有密钥，不能给它密钥");
  if (key !== null && key.uid === null) throw new Error("只读密钥所属的子账户未知");
  const body: SourceEnable["body"] = {
    version: 1,
    type: "source_enable",
    action: "enable",
    strategy: manifest.id,
    manifest_hash: await itemHash(manifest),
    env,
    ...(key === null ? {} : { read_key: key.keyId, subaccount_uid: key.uid as string }),
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

/**
 * Takes the running source off. `liveHash` is what the supervisor says runs; the disable names
 * the hash of `manifest` as computed here, and is not built when the two differ.
 */
export async function buildSourceDisable(
  manifest: SourceManifest,
  liveHash: string | null,
  fresh: Fresh = {},
): Promise<SourceDisable> {
  const hash = await itemHash(manifest);
  if (hash !== liveHash) throw new Error("所示描述不是正在运行的版本");
  const body: SourceDisable["body"] = {
    version: 1,
    type: "source_enable",
    action: "disable",
    strategy: manifest.id,
    manifest_hash: hash,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}
