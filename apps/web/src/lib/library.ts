// The key library as the console shows it and adds to it (contracts/README.md, "Key library").
// A trade key is held by the signer and a read-only key by the supervisor; each reports its own
// keys, with the venue's labels and the environment whose endpoint answered. The console only
// shows those reports and trusts nothing in them; an add is sealed here, in the browser, to the
// one holder the human's choice names. A strategy's enable names one trade and one read-only key.
// Formats: contracts/schemas/library_key.schema.json and library_status.schema.json.
import type { Env } from "./env";
import { itemHash } from "./item-hash";
import { RECIPIENT, sealEnvelope, type ApiKey, type Envelope, type Role } from "./key-intake";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration";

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
  /** The strategy whose enable names the key; null when it serves none. */
  bound: { strategy: string } | null;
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
  /** The strategies enabled on the sub-account, when any is. */
  account: string | null;
  keys: LibraryKey[];
}

/**
 * Keys by the sub-account their holder reported, in uid order, keys by name within; a removed
 * key is left out. `accounts` maps a uid to the strategies enabled on it.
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

/** The library keys an enable may name for its strategy, by permission. */
export interface EnableChoice {
  trade: LibraryKey[];
  read: LibraryKey[];
}

/**
 * The keys an enable of `strategy` on `env` may name: stored, reported for that environment,
 * and serving no other strategy. A key serving this strategy already comes first. The holders
 * check all of it again, and that the two are of one subaccount, when the enable arrives.
 */
export function enableChoice(strategy: string, env: Env, library: LibraryKey[]): EnableChoice {
  const here = (k: LibraryKey) => k.bound?.strategy === strategy;
  const fits = (holder: Holder) =>
    library
      .filter(
        (k) =>
          k.holder === holder &&
          k.state === "stored" &&
          k.env === env &&
          k.uid !== null &&
          (k.bound === null || here(k)),
      )
      .sort((a, b) => Number(here(b)) - Number(here(a)) || keyName(a).localeCompare(keyName(b)));
  return { trade: fits("signer"), read: fits("supervisor") };
}

/** The read-only keys of the trade key's subaccount, from those an enable may name. */
export const readKeysFor = (trade: LibraryKey | null, choice: EnableChoice): LibraryKey[] =>
  trade === null ? [] : choice.read.filter((k) => k.uid === trade.uid);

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
