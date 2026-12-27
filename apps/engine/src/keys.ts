// The key library. A read-only key is kept as the phone sealed it and opened only to read; a trade
// key never comes here: the phone proves it with one signed question the engine passes on.
import { createHash } from "node:crypto";
import type { KeyInfo, SignedQuery, ExchangeKey } from "@sunshine/exchanges/request";
import { keyedBy, keysOf, type Manifest } from "@sunshine/shared/package";
import {
  keyBinding,
  type Keys as Chosen,
  type OwnerRequest,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Capabilities } from "./capabilities.ts";
import type { Notices } from "./notify.ts";
import type { Seal } from "./seal.ts";
import type { Store } from "./store.ts";
import type { KeyData, Role, Thing } from "./things.ts";
import { cut, iso, logger, messageOf, nameOf, NoAnswer } from "./util.ts";

const log = logger("engine.keys");
const ROLES: [Role, string][] = [
  ["trade", "交易"],
  ["read", "只读"],
];
type Key = Thing<"exchange_key">;
type AddKey = Extract<OwnerRequest, { kind: "add_key" }>;
type UseKey = Extract<OwnerRequest, { kind: "use_key" }>;
type Found = Partial<KeyData>;
/** Whether the exchange stops it when it lies unused. */
type Checked = [why: string, found: Found, stops?: boolean];
type Said = Exclude<KeyInfo, { kind: "unknown" }>;

/** What a capability with keys says of one. */
export interface KeyCheck {
  /** Of the place it is a key to, as the owner knows it. */
  readonly name: string;
  /** Days without use after which a trade key that is bound to no IP is stopped there. */
  readonly idleDays: number;
  /** The id of a key as it was typed; null when it is not of the right form. */
  keyId(key: unknown): string | null;
  /** Whose it is and what it may do. */
  keyInfo(key: ExchangeKey): Promise<KeyInfo>;
  /** The id of the key that signed that question on the phone; null unless it is exactly that one. */
  keyInfoSigner(signed: unknown, at: string): string | null;
  /** The same asked with what the phone signed. */
  signedKeyInfo(signed: SignedQuery): Promise<KeyInfo>;
}

const DAY = 86_400_000;
/** How many days before the exchange stops an unused key the owner is told. */
const DAYS_LEFT = 4;

const fingerprint = (id: string): string => createHash("sha256").update(id).digest("hex");

export class Keys {
  readonly #store: Store;
  readonly #seal: Seal;
  readonly #notices: Notices;
  readonly #capabilities: Capabilities;
  /** Why a key cannot go, with those that go too: what still uses it. Set by the engine. */
  used: (id: string, going: Set<string>) => string = () => "";
  /** Tells the strategies on a key that it changed, and gives their names. Set by the engine. */
  changed: (id: string) => string[] = () => [];

  constructor(store: Store, seal: Seal, notices: Notices, capabilities: Capabilities) {
    this.#store = store;
    this.#seal = seal;
    this.#notices = notices;
    this.#capabilities = capabilities;
  }

  #report(k: Key): void {
    const { name, role, capability, account, account_name, main, label, reason } = k.data;
    const shown = { name, role, capability, account, account_name, main, label, reason };
    const use = this.#store.get("key_use", k.id)?.state ?? null;
    this.#store.report("key", { id: k.id, state: k.state, ...shown, use });
  }

  // Adding.

  /** Takes a key in after the exchange said what it is. Returns why not, or an empty text. */
  async add(r: AddKey, sealed: Sealed | null): Promise<string> {
    const store = this.#store;
    let k = store.get("exchange_key", r.target);
    if (k !== null && k.state !== "checking") return k.state === "usable" ? "" : k.data.reason;
    k ??= store.create("exchange_key", r.target, {
      ...{ name: r.name, role: r.role, capability: r.capability },
      ...{ account: "", account_name: "", main: false, label: "", reason: "", sealed: null },
    });
    let why = k.data.name ? this.#taken(k.data.name, k.id) : "";
    let found: Found = {};
    let stops: boolean | undefined;
    try {
      if (!why) [why, found, stops] = await this.check(k, r, sealed);
    } catch (e) {
      log.warn(`key ${k.id}: ${e instanceof NoAnswer ? messageOf(e) : nameOf(e)}`);
      why = e instanceof NoAnswer ? "交易所没有回应，请重新添加" : "看不懂交易所对这把密钥的回答";
    }
    store.tx(() => {
      if (why) store.move(k, "REFUSED", {}, { reason: why, sealed: null });
      else {
        store.move(k, "CONFIRMED", {}, found);
        if (stops) store.create("key_use", k.id, { used_at: iso(store.now()) });
      }
      this.#report(k);
    });
    return why;
  }

  #checks(k: Key): KeyCheck | null {
    return this.#capabilities.get(k.data.capability)?.keys ?? null;
  }

  /** Whose key it is, or that the exchange refuses it for good. Anything else is no answer. */
  #who(said: KeyInfo): Said {
    if (said.kind === "unknown")
      throw new NoAnswer(`the exchange said ${cut(said.reason, 80)} of the key`);
    return said;
  }

  #taken(name: string, id: string): string {
    const same = this.#store
      .all("exchange_key", "checking", "usable")
      .some((k) => k.id !== id && k.data.name === name);
    return same ? `已经有一把叫“${name}”了，换个名字` : "";
  }

  /** Why it may not come in, or what the exchange says of it. */
  async check(k: Key, r: AddKey, sealed: Sealed | null): Promise<Checked> {
    const { role } = k.data;
    const checks = this.#checks(k);
    if (checks === null) return ["引擎不认识这个交易所", {}];
    let opened: unknown;
    try {
      opened = await this.#seal.open(sealed!, await this.#binding(k));
    } catch {
      return ["密钥的内容打不开，请重新添加", {}];
    }
    const id = role === "read" ? checks.keyId(opened) : checks.keyInfoSigner(opened, r.signed_at);
    if (id === null) return [`${role === "read" ? "密钥" : "签名"}的格式不对，请重新添加`, {}];
    const said = this.#who(
      role === "read"
        ? await checks.keyInfo(opened as ExchangeKey)
        : await checks.signedKeyInfo(opened as SignedQuery),
    );
    if (said.kind === "refused") return [said.reason, {}];
    const may = new Set(said.can);
    if (role === "read" && !(may.size === 1 && may.has("read")))
      return ["这把密钥有别的权限，请换一把只有读取权限的", {}];
    if (role === "trade") {
      if (may.has("withdraw")) return [`这把密钥可以提币，请在 ${checks.name} 去掉提币权限`, {}];
      if (!may.has("trade")) return [`这把密钥没有交易权限，请在 ${checks.name} 打开`, {}];
    }
    const mark = fingerprint(id);
    for (const other of this.#store.all("exchange_key", "usable", "dead"))
      if (other.data.mark === mark && other.data.role === role)
        return [`这把已经加过了，叫“${other.data.name}”`, {}];
    const label = said.label.trim().slice(0, 40);
    const { account } = said;
    return [
      "",
      {
        name: k.data.name || this.#name(label, k),
        account,
        account_name: this.#accountName(k.data.capability, account),
        main: said.main,
        label,
        mark,
        sealed: role === "read" ? sealed : null,
      },
      role === "trade" && !said.bound,
    ];
  }

  /** Bound to this key's own entry, so a sealed key cannot be moved to another role. */
  #binding(k: Key) {
    return keyBinding({ target: k.id, role: k.data.role, capability: k.data.capability });
  }

  /** For a key the owner did not name: the exchange's own name, or its role and a number. */
  #name(label: string, k: Key): string {
    if (label && !this.#taken(label, k.id)) return label;
    const role = ROLES.find(([r]) => r === k.data.role)![1];
    let n = 1;
    while (this.#taken(`${role} ${n}`, k.id)) n++;
    return `${role} ${n}`;
  }

  #accountName(capability: string, account: string): string {
    return this.#of(capability, account)[0]?.data.account_name ?? "";
  }

  /** What was being checked was signed for a moment that has passed. */
  restarted(): void {
    for (const k of this.#store.all("exchange_key", "checking"))
      this.#store.tx(() => {
        const changes = { reason: "引擎重启了，请重新添加", sealed: null };
        this.#store.move(k, "REFUSED", {}, changes);
        this.#report(k);
      });
  }

  // Using.

  async readKey(id: string | null): Promise<ExchangeKey | null> {
    const k = id === null ? null : this.#store.get("exchange_key", id);
    if (k === null || k.state !== "usable" || k.data.sealed === null) return null;
    return (await this.#seal.open(k.data.sealed, await this.#binding(k))) as ExchangeKey;
  }

  /** What the owner calls the account, or its number at the exchange. */
  accountName(id: string): string {
    const k = this.#store.get("exchange_key", id);
    return k === null ? "" : k.data.account_name || k.data.account;
  }

  /** A usable read-only key of the same account, other than these. */
  another(id: string | null, besides: Set<string>): string | null {
    const k = id === null ? null : this.#store.get("exchange_key", id);
    if (k === null) return null;
    const found = this.#of(k.data.capability, k.data.account).find(
      (o) => o.state === "usable" && o.data.role === "read" && !besides.has(o.id),
    );
    return found?.id ?? null;
  }

  /** Whether this is the trade key the library knows by that entry. */
  signs(id: string, key: string): boolean {
    const k = this.#store.get("exchange_key", id);
    return k !== null && k.state === "usable" && k.data.mark === fingerprint(key);
  }

  /** Why a strategy cannot run on these keys, or an empty text. */
  problem(m: Manifest, chosen: Chosen): string {
    const accounts = new Set<string>();
    const wanted = keysOf(m);
    for (const [role, word] of ROLES) {
      const id = chosen[role];
      if (!wanted.includes(role)) {
        if (id !== null) return `这个策略不需要${word}密钥`;
        continue;
      }
      if (id === null) return `要选一把${word}密钥`;
      const k = this.#store.get("exchange_key", id);
      if (k === null || k.state !== "usable" || k.data.role !== role)
        return `${word}密钥不能用，换一把`;
      if (k.data.capability !== keyedBy(m)) return `${word}密钥不是这个交易所的`;
      accounts.add(k.data.account);
    }
    return accounts.size > 1 ? "两把密钥要来自同一个账户" : "";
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
        k.data[account ? "account_name" : "name"] = name;
        store.save(k);
        this.#report(k);
      }
    });
    return "";
  }

  #of(capability: string, account: string): Key[] {
    return this.#store
      .all("exchange_key", "usable", "dead")
      .filter((k) => k.data.capability === capability && k.data.account === account);
  }
  #meant(target: string): Key[] {
    if (!target.startsWith("account:")) {
      const one = this.#store.get("exchange_key", target);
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
        this.#report(k);
      }
      return "";
    });
  }

  /** The exchange answered something this key signed. */
  answered(id: string): void {
    const store = this.#store;
    const use = store.get("key_use", id);
    if (use === null) return;
    store.tx(() => {
      store.move(use, "USED", {}, { used_at: iso(store.now()) });
      this.#report(store.the("exchange_key", id));
    });
  }

  /** Passes on the one question the phone signed with a trade key, which counts as a use. */
  async use(r: UseKey, sealed: Sealed | null): Promise<string> {
    const k = this.#store.get("exchange_key", r.target);
    const checks = k && this.#checks(k);
    if (!k || !checks || k.state !== "usable" || k.data.role !== "trade")
      return "这把交易密钥不能用了";
    let opened: unknown;
    try {
      opened = await this.#seal.open(sealed!, await this.#binding(k));
    } catch {
      return "签名的内容打不开，请再试一次";
    }
    const signer = checks.keyInfoSigner(opened, r.signed_at);
    if (signer === null || !this.signs(k.id, signer)) return "签名用的不是这把密钥";
    let said: Said;
    try {
      said = this.#who(await checks.signedKeyInfo(opened as SignedQuery));
    } catch (e) {
      log.warn(`key ${k.id}: ${e instanceof NoAnswer ? messageOf(e) : nameOf(e)}`);
      return "交易所没有回应，请再试一次";
    }
    if (said.kind === "refused") {
      this.#died(k, said.reason);
      return said.reason;
    }
    this.answered(k.id);
    return "";
  }

  /** Tells the owner of trade keys the exchange will soon stop, once each time. */
  remind(): void {
    const store = this.#store;
    for (const use of store.all("key_use", "recent")) {
      const k = store.the("exchange_key", use.id);
      const most = this.#checks(k)?.idleDays;
      if (k.state !== "usable" || most === undefined) continue;
      const days = Math.floor((store.now().getTime() - Date.parse(use.data.used_at)) / DAY);
      if (days < most - DAYS_LEFT) continue;
      store.tx(() => {
        store.move(use, "UNUSED");
        this.#report(k);
        this.#notices.say("key", {
          ...{ tone: "bad", what: "快被停用", of: `交易密钥“${k.data.name}”`, quote: null },
          lines: [`已经 ${days} 天没用了，满 ${most} 天交易所会停用它`, "用一次，就能继续用"],
          open: { label: "去用一次", path: `/keys?use=${k.id}` },
        });
      });
    }
  }

  #died(k: Key, why: string): void {
    this.#store.tx(() => {
      if (this.#store.move(k, "EXCHANGE_REFUSED", {}, { reason: why }) === null) return;
      this.#report(k);
      const names = this.changed(k.id).join("、");
      this.#notices.say("key", {
        ...{
          tone: "bad",
          what: "不能用了",
          of: `${ROLES.find(([r]) => r === k.data.role)![1]}密钥“${k.data.name}”`,
          quote: null,
        },
        lines: [why, names && `${names} 要换一把才能继续下单`],
        open: { label: "去看密钥", path: "/keys" },
      });
    });
  }

  /** Asks the exchange about the keys the engine can ask with; no answer changes nothing. */
  async recheck(): Promise<void> {
    for (const k of this.#store.all("exchange_key", "usable")) {
      let said: Said;
      try {
        const key = await this.readKey(k.id);
        const checks = this.#checks(k);
        if (key === null || checks === null) continue;
        said = this.#who(await checks.keyInfo(key));
      } catch (e) {
        log.warn(`key ${k.id}: ${nameOf(e)}`);
        continue;
      }
      if (said.kind === "refused") this.#died(k, said.reason);
    }
  }
}
