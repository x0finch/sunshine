// The key library, the only place that opens one. What the engine keeps is stored as the phone sealed it
// and opened only to sign a question; what the phone keeps never comes here: it proves it with one
// signed question. Which keys a capability takes and who signs with each, the capability says; what a key may
// and may not be able to do is judged here, the same for all. Nobody else is ever handed a key.
import { createHash } from "node:crypto";
import {
  capabilityOf,
  type KeyInfo,
  type Net,
  type ReadKeyInfo,
} from "@sunshine/capabilities/tools";
import {
  exchangeName,
  secretOf,
  secretWord,
  signerOf,
  type ExchangeKey,
  type Query,
  type SecretSpec,
  type SignedQuery,
  type Signer,
} from "@sunshine/capabilities/sign";
import { keyedBy, keysOf, type Manifest } from "@sunshine/strategy/package";
import {
  keyBinding,
  type Keys as Chosen,
  type OwnerRequest,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Door } from "../door.ts";
import type { Seal } from "./seal.ts";
import type { Store } from "../store/store.ts";
import type { KeyData, Thing } from "../store/things.ts";
import { iso, KeyRefused, logger, messageOf, nameOf, NoAnswer, Refused } from "../util.ts";

const log = logger("engine.keys");
type Key = Thing<"exchangeKey">;
type AddKey = Extract<OwnerRequest, { kind: "addKey" }>;
type UseKey = Extract<OwnerRequest, { kind: "useKey" }>;

/** What sort of key one is, and the way to where it is asked about. */
interface At {
  spec: SecretSpec;
  format: Signer;
  readKeyInfo: ReadKeyInfo;
  net: Net;
}

const UNREADABLE = "引擎读不懂它存下的样子，请移除后重新添加";
export const NO_KEY = "这个策略的密钥不能用了，先给它换一把";
const DAY = 86_400_000;
/** How many days before the exchange stops an unused key the owner is told. */
const DAYS_LEFT = 4;

/** Why a key that may do this is not taken, or an empty text. One that signs by itself may do nothing but
 * read, and none may take money out. */
function unfit({ signing }: SecretSpec, { can }: KeyInfo, exchange: string): string {
  if (signing === "auto")
    return can.trade || can.withdraw || can.more
      ? "这把密钥有别的权限，请换一把只有读取权限的"
      : "";
  if (can.withdraw) return `这把密钥可以提币，请在 ${exchange} 去掉提币权限`;
  return can.trade ? "" : `这把密钥没有交易权限，请在 ${exchange} 打开`;
}
const fingerprint = (id: string): string => createHash("sha256").update(id).digest("hex");

export class Keys {
  readonly #store: Store;
  readonly #seal: Seal;
  readonly #door: Door;
  /** Why a key cannot go, with those that go too: what still uses it. Set by the engine. */
  used: (id: string, going: Set<string>) => string = () => "";

  constructor(store: Store, seal: Seal, door: Door) {
    this.#store = store;
    this.#seal = seal;
    this.#door = door;
  }

  report(k: Key): void {
    const { name, capability, secret, account, accountName, label, reason } = k.data;
    const signing = this.signing(k);
    const shown = { name, capability, secret, signing, account, accountName, label, reason };
    const use = this.#store.get("keyUse", k.id)?.state ?? null;
    this.#store.report("key", { id: k.id, state: k.state, ...shown, use });
  }

  // Adding.

  /** Takes a key in after the exchange said what it is. Returns why not, or an empty text. */
  async add(r: AddKey, sealed: Sealed | null): Promise<string> {
    const store = this.#store;
    let k = store.get("exchangeKey", r.target);
    if (k !== null && k.state !== "checking") return k.state === "usable" ? "" : k.data.reason;
    k ??= store.create("exchangeKey", r.target, {
      ...{ name: r.name, capability: r.capability, secret: r.secret },
      ...{ account: "", accountName: "", label: "", reason: "", sealed: null },
    });
    let why = k.data.name ? this.#taken(k.data.name, k.id) : "";
    let found: Partial<KeyData> = {};
    try {
      if (!why) found = await this.check(k, r, sealed);
    } catch (e) {
      if (e instanceof Refused) why = e.message;
      else {
        log.warn(`key ${k.id}: ${e instanceof NoAnswer ? messageOf(e) : nameOf(e)}`);
        why = e instanceof NoAnswer ? "交易所没有回应，请重新添加" : "看不懂交易所对这把密钥的回答";
      }
    }
    store.tx(() => {
      if (why) return store.move(k, "REFUSED", {}, { reason: why, sealed: null });
      store.move(k, "CONFIRMED", {}, found);
      if (found.idleDays) store.create("keyUse", k.id, { usedAt: iso(store.now()) });
    });
    return why;
  }

  #at(k: Key): At | null {
    const { capability: id, secret } = k.data;
    const capability = capabilityOf(id);
    const spec = secretOf(id, secret);
    const format = signerOf(id);
    if (!capability?.readKeyInfo || !format || spec === null) return null;
    const net = this.#door.for(id, capability.origins);
    return { spec, format, readKeyInfo: capability.readKeyInfo, net };
  }
  /** Who signs with it. One the engine knows nothing of signs nothing by itself. */
  signing(k: Key): "auto" | "manual" {
    return secretOf(k.data.capability, k.data.secret)?.signing ?? "manual";
  }

  /** The question of what a key may do, signed with it now. */
  async #proofOf({ format, net }: At, key: ExchangeKey): Promise<[SignedQuery, at: string]> {
    const at = iso(net.now());
    const question = format.buildKeyInfoQuery();
    const proof = await format.signQuery(question, key, at);
    return [proof, at];
  }
  /** The id of the key that signed that question; null unless it is exactly that one. */
  #signedBy({ format }: At, proof: unknown, at: string): string | null {
    const question = format.buildKeyInfoQuery();
    return format.readSigner(question, proof, at);
  }
  /** Asks it. Raises Refused when the key may do too much or too little. */
  async #ask({ spec, readKeyInfo, net }: At, k: Key, proof: unknown): Promise<KeyInfo> {
    // #signedBy held it to exactly that question.
    const found = await readKeyInfo(proof as SignedQuery, net);
    const why = unfit(spec, found, exchangeName(k.data.capability));
    if (why) throw new Refused(why);
    return found;
  }

  #taken(name: string, id: string): string {
    const same = this.#store
      .all("exchangeKey", "checking", "usable")
      .some((k) => k.id !== id && k.data.name === name);
    return same ? `已经有一把叫“${name}”了，换个名字` : "";
  }

  /** What there is to store of it. Raises Refused with why it may not come in. */
  async check(k: Key, r: AddKey, sealed: Sealed | null): Promise<Partial<KeyData>> {
    const { secret, capability } = k.data;
    const at = this.#at(k);
    if (at === null) throw new Refused("引擎不认识这个交易所");
    const own = at.spec.signing === "auto";
    let opened: unknown;
    try {
      const bound = await this.#binding(k);
      opened = await this.#seal.open(sealed!, bound);
    } catch {
      throw new Refused("密钥的内容打不开，请重新添加");
    }
    if (own && !typed(opened, at.spec)) throw new Refused("密钥的格式不对，请重新添加");
    // One that stays on the phone was signed with there.
    const [proof, signedAt] = own
      ? await this.#proofOf(at, opened as ExchangeKey)
      : [opened, r.signedAt];
    const id = this.#signedBy(at, proof, signedAt);
    if (id === null) throw new Refused("签名的格式不对，请重新添加");
    const { account, label: called, idleDays } = await this.#ask(at, k, proof);
    const mark = fingerprint(id);
    for (const other of this.#store.all("exchangeKey", "usable", "dead"))
      if (other.data.mark === mark && other.data.secret === secret)
        throw new Refused(`这把已经加过了，叫“${other.data.name}”`);
    const label = called.trim().slice(0, 40);
    return {
      name: k.data.name || this.#name(label, k),
      account,
      accountName: this.#accountName(capability, account),
      ...{ label, mark },
      sealed: own ? sealed : null,
      // What the engine keeps it uses itself, so it never lies unused.
      idleDays: own ? null : idleDays,
    };
  }

  /** Bound to this key's own entry, so a sealed key cannot be moved to another purpose. */
  #binding(k: Key) {
    return keyBinding({ target: k.id, secret: k.data.secret, capability: k.data.capability });
  }

  /** For a key the owner did not name: the exchange's own name, or its sort and a number. */
  #name(label: string, k: Key): string {
    if (label && !this.#taken(label, k.id)) return label;
    const word = this.word(k);
    let n = 1;
    while (this.#taken(`${word} ${n}`, k.id)) n++;
    return `${word} ${n}`;
  }

  /** What sort of key it is, in a word. */
  word(k: Key): string {
    return secretWord(k.data.capability, k.data.secret);
  }

  #accountName(capability: string, account: string): string {
    return this.#of(capability, account)[0]?.data.accountName ?? "";
  }

  /** What was being checked was signed for a moment that has passed. One stored in a form this engine
   * does not read, as of a time with other names, is not left looking usable: the owner is told. */
  restarted(): void {
    for (const k of this.#store.all("exchangeKey", "checking"))
      this.#store.move(k, "REFUSED", {}, { reason: "引擎重启了，请重新添加", sealed: null });
    // Said again as they are now: the frontend may hold them as an engine before this one said them.
    for (const k of this.#store.all("exchangeKey", "usable", "dead")) this.report(k);
    for (const k of this.#store.all("exchangeKey", "usable"))
      if (secretOf(k.data.capability, k.data.secret) === null)
        this.#store.move(k, "UNREADABLE", {}, { reason: UNREADABLE });
  }

  // Using.

  /** Signs one question with a key the engine keeps, which is open for no longer than that. Raises Refused when
   * there is no such key to use. */
  async sign(id: string | null, query: Query): Promise<SignedQuery> {
    const k = id === null ? null : this.#store.get("exchangeKey", id);
    if (k === null) throw new Refused(NO_KEY);
    const format = signerOf(k.data.capability);
    const key = await this.#open(k);
    if (!format || !key) throw new Refused(NO_KEY);
    return format.signQuery(query, key, iso(this.#store.now()));
  }
  async #open(k: Key): Promise<ExchangeKey | null> {
    if (k.state !== "usable" || k.data.sealed === null) return null;
    const bound = await this.#binding(k);
    const opened = await this.#seal.open(k.data.sealed, bound);
    return opened as ExchangeKey;
  }

  /** This key, or another of its sort and account once this one is gone. */
  usable(id: string | null): string | null {
    const k = id === null ? null : this.#store.get("exchangeKey", id);
    return k?.state === "usable" ? id : this.another(id, new Set());
  }

  /** What the owner calls the account, or its number at the exchange. */
  accountName(id: string): string {
    const k = this.#store.get("exchangeKey", id);
    return k === null ? "" : k.data.accountName || k.data.account;
  }

  /** A usable key of the same sort and account, other than these. */
  another(id: string | null, besides: Set<string>): string | null {
    const k = id === null ? null : this.#store.get("exchangeKey", id);
    if (k === null) return null;
    const found = this.#of(k.data.capability, k.data.account).find(
      (o) => o.state === "usable" && o.data.secret === k.data.secret && !besides.has(o.id),
    );
    return found?.id ?? null;
  }

  /** Whether this is the key the library knows by that entry. */
  signs(id: string, key: string): boolean {
    const k = this.#store.get("exchangeKey", id);
    return k !== null && k.state === "usable" && k.data.mark === fingerprint(key);
  }

  /** Why a strategy cannot run on these keys, or an empty text. */
  problem(m: Manifest, chosen: Chosen): string {
    const accounts = new Set<string>();
    const wanted = keysOf(m);
    const capability = keyedBy(m) ?? "";
    for (const [secret, id] of Object.entries(chosen)) {
      const k = this.#store.get("exchangeKey", id);
      if (!wanted.includes(secret)) return `这个策略不需要${k ? this.word(k) : "这把"}密钥`;
    }
    for (const secret of wanted) {
      const word = secretWord(capability, secret);
      const id = chosen[secret];
      if (id === undefined) return `要选一把${word}密钥`;
      const k = this.#store.get("exchangeKey", id);
      if (k === null || k.state !== "usable" || k.data.secret !== secret)
        return `${word}密钥不能用，换一把`;
      if (k.data.capability !== capability) return `${word}密钥不是这个交易所的`;
      accounts.add(k.data.account);
    }
    return accounts.size > 1 ? "选的密钥要来自同一个账户" : "";
  }

  // Looking after them.

  /** A key by its id, or an account as `account:<exchange>:<its number at the exchange>`. */
  rename(target: string, name: string): string {
    const store = this.#store;
    const account = target.startsWith("account:");
    const keys = this.#meant(target);
    if (!keys.length) return "这把密钥已经不在了";
    const why = account ? "" : this.#taken(name, target);
    if (why) return why;
    store.tx(() => {
      for (const k of keys) {
        k.data[account ? "accountName" : "name"] = name;
        store.save(k);
        this.report(k);
      }
    });
    return "";
  }

  #of(capability: string, account: string): Key[] {
    return this.#store
      .all("exchangeKey", "usable", "dead")
      .filter((k) => k.data.capability === capability && k.data.account === account);
  }
  #meant(target: string): Key[] {
    if (!target.startsWith("account:")) {
      const one = this.#store.get("exchangeKey", target);
      return one ? [one] : [];
    }
    const [, capability = "", ...number] = target.split(":");
    return this.#of(capability, number.join(":"));
  }

  /** A key, or every key of an account: all of them or none. */
  remove(target: string): string {
    const keys = this.#meant(target);
    if (!keys.length) return "这把密钥已经不在了";
    const going = new Set(keys.map((k) => k.id));
    for (const k of keys) {
      // A dead one reads nothing any more, so nothing but a strategy can still need it.
      const why = this.used(k.id, going);
      if (why) return why;
    }
    return this.#store.tx(() => {
      for (const k of keys) {
        if (this.#store.move(k, "REMOVED", {}, { sealed: null }) === null)
          return "这把密钥已经不在了";
      }
      return "";
    });
  }

  /** The exchange answered something this key signed. */
  answered(id: string): void {
    const store = this.#store;
    const use = store.get("keyUse", id);
    if (use === null) return;
    store.move(use, "USED", {}, { usedAt: iso(store.now()) });
  }

  /** Passes on the one question the phone signed with a key it keeps, which counts as a use. */
  async use(r: UseKey, sealed: Sealed | null): Promise<string> {
    const k = this.#store.get("exchangeKey", r.target);
    const at = k && this.#at(k);
    if (!k || !at || k.state !== "usable" || at.spec.signing !== "manual")
      return "这把交易密钥不能用了";
    let opened: unknown;
    try {
      const bound = await this.#binding(k);
      opened = await this.#seal.open(sealed!, bound);
    } catch {
      return "签名的内容打不开，请再试一次";
    }
    const signer = this.#signedBy(at, opened, r.signedAt);
    if (signer === null || !this.signs(k.id, signer)) return "签名用的不是这把密钥";
    try {
      await this.#ask(at, k, opened);
    } catch (e) {
      if (e instanceof KeyRefused) this.#died(k, e.message);
      if (e instanceof Refused) return e.message;
      log.warn(`key ${k.id}: ${e instanceof NoAnswer ? messageOf(e) : nameOf(e)}`);
      return "交易所没有回应，请再试一次";
    }
    this.answered(k.id);
    return "";
  }

  /** How long a key was not used, and after how long the exchange stops it. */
  idle(id: string): { days: number; most: number } | null {
    const k = this.#store.the("exchangeKey", id);
    const use = this.#store.get("keyUse", id);
    const most = k.data.idleDays;
    if (k.state !== "usable" || use === null || !most) return null;
    const days = Math.floor((this.#store.now().getTime() - Date.parse(use.data.usedAt)) / DAY);
    return { days, most };
  }
  /** Finds the keys the exchange will soon stop. */
  remind(): void {
    for (const use of this.#store.all("keyUse", "recent")) {
      const idle = this.idle(use.id);
      if (idle && idle.days >= idle.most - DAYS_LEFT) this.#store.move(use, "UNUSED");
    }
  }

  #died(k: Key, why: string): void {
    this.#store.move(k, "EXCHANGE_REFUSED", {}, { reason: why });
  }

  /** Asks the exchange about the keys the engine can ask with; no answer changes nothing. */
  async recheck(): Promise<void> {
    for (const k of this.#store.all("exchangeKey", "usable"))
      try {
        const key = await this.#open(k);
        const at = this.#at(k);
        if (key === null || at === null) continue;
        const [proof] = await this.#proofOf(at, key);
        await this.#ask(at, k, proof);
      } catch (e) {
        if (e instanceof KeyRefused) this.#died(k, e.message);
        else log.warn(`key ${k.id}: ${nameOf(e)}`);
      }
  }
}
/** Whether it is a key as the capability's form has it typed. */
function typed(key: unknown, { fields }: SecretSpec): boolean {
  if (typeof key !== "object" || key === null) return false;
  return (
    Object.keys(key).sort().join() ===
    fields
      .map((f) => f.name)
      .sort()
      .join()
  );
}
