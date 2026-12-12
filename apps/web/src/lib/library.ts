// The key library as the console shows it and adds to it (contracts/README.md, "Key library").
// A trade key is held by the signer and a read-only key by the supervisor; each reports its own
// keys, with the venue's labels and the environment whose endpoint answered. The console only
// shows those reports and trusts nothing in them; an add is sealed here, in the browser, to the
// one holder the human's choice names. A binding points a manifest's slots at library keys.
// Formats: contracts/schemas/library_key.schema.json, library_status.schema.json and
// key_binding.schema.json.
import { ENV_LABEL, type Env } from "./env";
import { itemHash } from "./item-hash";
import { RECIPIENT, sealEnvelope, type ApiKey, type Envelope, type Role } from "./key-intake";
import { ACCESS, type Manifest } from "./manifest";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration-v2";

export type Holder = "signer" | "supervisor";

export const ROLE_OF: Record<Holder, Role> = { signer: "trade", supervisor: "read" };

/**
 * One library key: what its holder last reported, under the name the human gave it here.
 * `pending` is a key the human added that its holder has not reported on yet.
 */
export interface LibraryKey {
  keyId: string;
  holder: Holder;
  name: string | null;
  state: "stored" | "refused" | "venue_refused" | "removed" | "pending";
  reason: string | null;
  /** The venue's account the key belongs to; null until the venue answered for it. */
  uid: string | null;
  /** The note the human gave the key at OKX. */
  label: string | null;
  env: Env | null;
  /**
   * Whether OKX reported the key bound to an IP; null until it answered. A trade key may be
   * bound to none while the signer's egress IPs are not configured.
   */
  ipBound: boolean | null;
  bound: { strategy: string; slot: string } | null;
}

export const STATE_WORD: Record<LibraryKey["state"], string> = {
  stored: "可用",
  refused: "已拒绝",
  venue_refused: "交易所已拒绝",
  removed: "已删除",
  pending: "核验中",
};

/** The key's name: the one given here, else its note at OKX, else its fingerprint. */
export const keyName = (k: LibraryKey): string =>
  k.name ?? (k.label ? k.label : k.keyId.slice(0, 12));

export interface KeyGroup {
  /** The OKX sub-account's uid; null for keys the venue has not answered for yet. */
  uid: string | null;
  /** The sub-account's name as an approved or stored manifest names it, when one does. */
  account: string | null;
  keys: LibraryKey[];
}

/**
 * Keys by the sub-account their holder reported, in uid order, keys by name within; a removed
 * key is left out. `accounts` maps a uid to the sub-account name the manifests give it.
 */
export function libraryGroups(keys: LibraryKey[], accounts: Record<string, string>): KeyGroup[] {
  const groups = new Map<string, KeyGroup>();
  for (const k of keys) {
    if (k.state === "removed") continue;
    const at = k.uid ?? "";
    const g = groups.get(at) ?? {
      uid: k.uid,
      account: k.uid === null ? null : (accounts[k.uid] ?? null),
      keys: [],
    };
    g.keys.push(k);
    groups.set(at, g);
  }
  return [...groups.values()]
    .sort((a, b) => (a.uid === null ? 1 : b.uid === null ? -1 : a.uid.localeCompare(b.uid)))
    .map((g) => ({ ...g, keys: g.keys.sort((a, b) => keyName(a).localeCompare(keyName(b))) }));
}

/** One key slot of the manifest being enabled, and the library key shown for it. */
export interface EnableSlot {
  slot: string;
  permission: Role;
  /** What the slot is called beside its key: its permission, or its name when two share one. */
  label: string;
  /** The key the binding will name for the slot; null when none fits. */
  key: LibraryKey | null;
  /** What is missing when no key fits, in the human's words. */
  missing: string | null;
}

/**
 * The library key for each slot of `manifest` on `env`: held by the holder of the slot's
 * permission, stored, reported for that environment and for the manifest's sub-account, and
 * filling no other strategy's slot. A key already filling the slot is kept; else the first by
 * name that no earlier slot took, since one key fills one slot. The holders check all of it
 * again when the slot is bound.
 */
export function enableSlots(manifest: Manifest, env: Env, library: LibraryKey[]): EnableSlot[] {
  const count = (p: Role) => manifest.keys.filter((k) => k.permission === p).length;
  const taken = new Set<string>();
  return manifest.keys.map((k) => {
    const here = (key: LibraryKey) =>
      key.bound !== null && key.bound.strategy === manifest.id && key.bound.slot === k.slot;
    const fits = library
      .filter(
        (key) =>
          ROLE_OF[key.holder] === k.permission &&
          key.state === "stored" &&
          key.env === env &&
          key.uid === manifest.subaccount_uid &&
          (key.bound === null || here(key)) &&
          !taken.has(key.keyId),
      )
      .sort((a, b) => Number(here(b)) - Number(here(a)) || keyName(a).localeCompare(keyName(b)));
    const key = fits[0] ?? null;
    if (key !== null) taken.add(key.keyId);
    return {
      slot: k.slot,
      permission: k.permission,
      label: count(k.permission) > 1 ? k.slot : ACCESS[k.permission],
      key,
      missing: key !== null ? null : `没有${ENV_LABEL[env]}${ACCESS[k.permission]}密钥`,
    };
  });
}

/** Whether some slot of the strategy's manifest has no library key filling it. */
export const unbound = (manifest: Manifest, library: LibraryKey[]): boolean =>
  manifest.keys.some(
    (k) =>
      !library.some(
        (key) =>
          key.state === "stored" &&
          key.bound !== null &&
          key.bound.strategy === manifest.id &&
          key.bound.slot === k.slot,
      ),
  );

export interface KeyBinding {
  id: string;
  body: {
    version: 1;
    type: "key_binding";
    strategy: string;
    subaccount: string;
    subaccount_uid: string;
    manifest: string;
    keys: Record<string, string>;
    nonce: string;
    expires_at: string;
  };
}

/**
 * The binding of exactly the keys `slots` shows, for the manifest they were chosen for; not
 * built while a slot has none. The manifest hash is computed here, from the manifest shown.
 */
export async function buildKeyBinding(
  manifest: Manifest,
  slots: EnableSlot[],
  fresh: Fresh = {},
): Promise<KeyBinding> {
  const keys: Record<string, string> = {};
  for (const s of slots) {
    if (s.key === null) throw new Error(s.missing ?? "缺少密钥");
    keys[s.slot] = s.key.keyId;
  }
  const body: KeyBinding["body"] = {
    version: 1,
    type: "key_binding",
    strategy: manifest.id,
    subaccount: manifest.subaccount,
    subaccount_uid: manifest.subaccount_uid,
    manifest: await itemHash({ ...manifest }),
    keys,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

export interface LibraryAdd {
  id: string;
  body: {
    version: 1;
    type: "library_key";
    action: "add";
    venue: "okx";
    key_id: string;
    recipient: Holder;
    envelope: string;
    nonce: string;
    expires_at: string;
  };
  envelope: Envelope;
}

/** SHA-256 of the API key string, lower-case hex: the library key's id. */
export async function keyIdOf(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One key for the library, sealed to the holder `role` names (trade: signer, read: supervisor)
 * and to no one else. Only the envelope and the hashes leave the browser.
 */
export async function buildLibraryAdd(
  role: Role,
  key: ApiKey,
  recipients: Record<Holder, string>,
  fresh: Fresh = {},
): Promise<LibraryAdd> {
  const to = RECIPIENT[role];
  const envelope = await sealEnvelope(key, to, recipients[to]);
  const body: LibraryAdd["body"] = {
    version: 1,
    type: "library_key",
    action: "add",
    venue: "okx",
    key_id: await keyIdOf(key.apiKey),
    recipient: to,
    envelope: await itemHash({ ...envelope }),
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body, envelope };
}
