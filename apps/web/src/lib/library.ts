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

// The reason a holder gives for each OKX answer that rules a key out, stored as the contract
// spells it (contracts/okx_key_errors.json) and said in Chinese here. Every other reason a
// holder writes is Chinese already.
const KEY_REASON: Record<string, string> = {
  "OKX blocked the key's account": "OKX 封禁了密钥所属的账户",
  "OKX says the key's account does not exist": "OKX 说密钥所属的账户不存在",
  "OKX froze the key": "OKX 冻结了这把密钥",
  "the key is not for this OKX environment (live or demo)":
    "密钥不属于这个 OKX 环境（实盘或模拟盘）",
  "OKX says the key's passphrase is wrong": "OKX 说密钥的口令不对",
  "the key's IP whitelist does not admit this machine": "密钥的 IP 白名单不包含这台机器",
  "OKX does not know the key": "OKX 不认识这把密钥",
  "OKX says the key's secret does not sign": "OKX 说密钥的私钥签名无效",
  "OKX says the key does not exist": "OKX 说这把密钥不存在",
  "OKX says the key may not read its account": "OKX 说这把密钥无权读取账户",
};

/** Why a holder refused a key or took it out of use, as the page says it. */
export const keyReason = (reason: string | null): string | undefined =>
  reason === null ? undefined : (KEY_REASON[reason] ?? reason);

/**
 * One library key: what its holder last reported, under the name the human gave it here, if any.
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

/**
 * A reported key's state, given the add the human made here last. A report on an older request
 * than that add is not its answer: the holder has yet to decide it, unless the key is already
 * stored, which a refused add never changes and the holder then reports nothing new for.
 */
export const libraryState = (
  reported: Exclude<LibraryKey["state"], "pending">,
  reportedFor: string,
  added: string | null,
): LibraryKey["state"] =>
  added === null || added.trim() === reportedFor.trim() || reported === "stored"
    ? reported
    : "pending";

/** The key's name: the one given here, else its note at OKX, else its fingerprint. */
export const keyName = (k: LibraryKey): string =>
  k.name ?? (k.label ? k.label : k.keyId.slice(0, 12));

/**
 * The keys that wait for their holder, as one string: empty when none does. The page reads again
 * while it is not empty, and a newly added key starts the wait afresh.
 */
export const pendingKeys = (keys: LibraryKey[]): string =>
  keys
    .filter((k) => k.state === "pending")
    .map((k) => `${k.holder}:${k.keyId}`)
    .sort()
    .join(" ");

export interface KeyGroup {
  /** The OKX sub-account's uid; null for keys the venue has not answered for yet. */
  uid: string | null;
  /** The name the human gave the sub-account here; OKX does not tell a sub-account's key. */
  name: string | null;
  keys: LibraryKey[];
}

export const subaccountTitle = (uid: string, names: Record<string, string>): string =>
  names[uid] ?? uid;

/**
 * Keys by the sub-account their holder reported, in uid order, keys by name within; a removed
 * key is left out. `names` maps a uid to the name given to the sub-account here.
 */
export function libraryGroups(keys: LibraryKey[], names: Record<string, string>): KeyGroup[] {
  const groups = new Map<string, KeyGroup>();
  for (const k of keys) {
    if (k.state === "removed") continue;
    const at = k.uid ?? "";
    const g = groups.get(at) ?? {
      uid: k.uid,
      name: k.uid === null ? null : (names[k.uid] ?? null),
      keys: [],
    };
    g.keys.push(k);
    groups.set(at, g);
  }
  return [...groups.values()]
    .sort((a, b) => (a.uid === null ? 1 : b.uid === null ? -1 : a.uid.localeCompare(b.uid)))
    .map((g) => ({
      ...g,
      keys: g.keys.sort((a, b) => keyName(a).localeCompare(keyName(b), "en")),
    }));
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
      .sort(
        (a, b) => Number(here(b)) - Number(here(a)) || keyName(a).localeCompare(keyName(b), "en"),
      );
  return { trade: fits("signer"), read: fits("supervisor") };
}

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
