// The key library, the only place that opens one. What the engine keeps is stored as the phone sealed it
// and opened only to sign a question; what the phone keeps never comes here: it proves it with one
// signed question. Which keys a service takes, where each is kept and how it is checked, the service
// says; nobody else is ever handed a key.
import { createHash } from "node:crypto";
import type { ExchangeKey, Query, SignedQuery } from "@sunshine/exchanges/request";
import { SERVICES as SPECS, type ServiceSpec } from "@sunshine/shared/services";
import { keyedBy, keysOf, type Manifest } from "@sunshine/shared/package";
import {
  keyBinding,
  type Keys as Chosen,
  type OwnerRequest,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Door } from "./door.ts";
import type { Seal } from "./seal.ts";
import { serviceOf, type AnyService } from "./services.ts";
import type { Checks, Net } from "./services/service.ts";
import type { Store } from "./store.ts";
import type { KeyData, Role, Thing } from "./things.ts";
import { iso, KeyRefused, logger, messageOf, nameOf, NoAnswer, Refused } from "./util.ts";

const log = logger("engine.keys");
const ROLES: [Role, string][] = [
  ["trade", "交易"],
  ["read", "只读"],
];
type Key = Thing<"exchange_key">;
type AddKey = Extract<OwnerRequest, { kind: "add_key" }>;
type UseKey = Extract<OwnerRequest, { kind: "use_key" }>;

/** One of a service's keys as it is checked, and the way to where it is asked about. */
interface At {
  service: AnyService;
  checks: Checks;
  keptOn: "engine" | "signer";
  fields: string[];
  net: Net;
}

export const NO_KEY = "这个策略的密钥不能用了，先给它换一把";
const DAY = 86_400_000;
/** How many days before the exchange stops an unused key the owner is told. */
const DAYS_LEFT = 4;

export const wordOf = (role: Role): string => ROLES.find(([r]) => r === role)![1];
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
    const { name, role, service, account, account_name, main, label, reason } = k.data;
    const shown = { name, role, service, account, account_name, main, label, reason };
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
      ...{ name: r.name, role: r.role, service: r.service },
      ...{ account: "", account_name: "", main: false, label: "", reason: "", sealed: null },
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
      if (found.idle_days) store.create("key_use", k.id, { used_at: iso(store.now()) });
    });
    return why;
  }

  #at(k: Key): At | null {
    const { service: id, role } = k.data;
    const service = serviceOf(id);
    const spec = (SPECS as Record<string, ServiceSpec>)[id]?.secrets[role];
    if (service === null || spec === undefined) return null;
    const { keptOn, fields } = spec;
    const net = this.#door.for(id, service.reach);
    const names = fields.map((f) => f.name);
    return { service, checks: service.secrets[role]!, keptOn, fields: names, net };
  }

  /** The question of what a key may do, signed with it now. */
  async #proofOf({ service, net }: At, key: ExchangeKey): Promise<[SignedQuery, at: string]> {
    const signs = service.signs!;
    const at = iso(net.now());
    const proof = await signs.signQuery(signs.buildKeyInfoQuery(), key, at);
    return [proof, at];
  }

  #taken(name: string, id: string): string {
    const same = this.#store
      .all("exchange_key", "checking", "usable")
      .some((k) => k.id !== id && k.data.name === name);
    return same ? `已经有一把叫“${name}”了，换个名字` : "";
  }

  /** What there is to store of it. Raises Refused with why it may not come in. */
  async check(k: Key, r: AddKey, sealed: Sealed | null): Promise<Partial<KeyData>> {
    const { role, service } = k.data;
    const at = this.#at(k);
    if (at === null) throw new Refused("引擎不认识这个交易所");
    const own = at.keptOn === "engine";
    let opened: unknown;
    try {
      const bound = await this.#binding(k);
      opened = await this.#seal.open(sealed!, bound);
    } catch {
      throw new Refused("密钥的内容打不开，请重新添加");
    }
    if (own && !typed(opened, at.fields)) throw new Refused("密钥的格式不对，请重新添加");
    // One that stays on the phone was signed with there.
    const [proof, signedAt] = own
      ? await this.#proofOf(at, opened as ExchangeKey)
      : [opened, r.signed_at];
    const id = at.checks.signedBy(proof, signedAt);
    if (id === null) throw new Refused("签名的格式不对，请重新添加");
    const {
      account,
      main,
      label: called,
      idleDays,
    } = await at.checks.check(proof as SignedQuery, at.net);
    const mark = fingerprint(id);
    for (const other of this.#store.all("exchange_key", "usable", "dead"))
      if (other.data.mark === mark && other.data.role === role)
        throw new Refused(`这把已经加过了，叫“${other.data.name}”`);
    const label = called.trim().slice(0, 40);
    return {
      name: k.data.name || this.#name(label, k),
      account,
      account_name: this.#accountName(service, account),
      ...{ main, label, mark },
      sealed: own ? sealed : null,
      // What the engine keeps it uses itself, so it never lies unused.
      idle_days: own ? null : idleDays,
    };
  }

  /** Bound to this key's own entry, so a sealed key cannot be moved to another role. */
  #binding(k: Key) {
    return keyBinding({ target: k.id, role: k.data.role, service: k.data.service });
  }

  /** For a key the owner did not name: the exchange's own name, or its role and a number. */
  #name(label: string, k: Key): string {
    if (label && !this.#taken(label, k.id)) return label;
    const role = wordOf(k.data.role);
    let n = 1;
    while (this.#taken(`${role} ${n}`, k.id)) n++;
    return `${role} ${n}`;
  }

  #accountName(service: string, account: string): string {
    return this.#of(service, account)[0]?.data.account_name ?? "";
  }

  /** What was being checked was signed for a moment that has passed. */
  restarted(): void {
    for (const k of this.#store.all("exchange_key", "checking"))
      this.#store.move(k, "REFUSED", {}, { reason: "引擎重启了，请重新添加", sealed: null });
  }

  // Using.

  /** Signs one question with a read-only key, which is open for no longer than that. Raises Refused when
   * there is no such key to use. */
  async sign(id: string | null, query: Query): Promise<SignedQuery> {
    const k = id === null ? null : this.#store.get("exchange_key", id);
    if (k === null) throw new Refused(NO_KEY);
    const signs = serviceOf(k.data.service)?.signs;
    const key = await this.#open(k);
    if (!signs || !key) throw new Refused(NO_KEY);
    return signs.signQuery(query, key, iso(this.#store.now()));
  }
  async #open(k: Key): Promise<ExchangeKey | null> {
    if (k.state !== "usable" || k.data.sealed === null) return null;
    const bound = await this.#binding(k);
    const opened = await this.#seal.open(k.data.sealed, bound);
    return opened as ExchangeKey;
  }

  /** This read-only key, or another of its account once this one is gone. */
  usable(id: string | null): string | null {
    const k = id === null ? null : this.#store.get("exchange_key", id);
    return k?.state === "usable" ? id : this.another(id, new Set());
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
    const found = this.#of(k.data.service, k.data.account).find(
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
      if (k.data.service !== keyedBy(m)) return `${word}密钥不是这个交易所的`;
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
        this.report(k);
      }
    });
    return "";
  }

  #of(service: string, account: string): Key[] {
    return this.#store
      .all("exchange_key", "usable", "dead")
      .filter((k) => k.data.service === service && k.data.account === account);
  }
  #meant(target: string): Key[] {
    if (!target.startsWith("account:")) {
      const one = this.#store.get("exchange_key", target);
      return one ? [one] : [];
    }
    const [, service = "", ...number] = target.split(":");
    return this.#of(service, number.join(":"));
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
    const use = store.get("key_use", id);
    if (use === null) return;
    store.move(use, "USED", {}, { used_at: iso(store.now()) });
  }

  /** Passes on the one question the phone signed with a trade key, which counts as a use. */
  async use(r: UseKey, sealed: Sealed | null): Promise<string> {
    const k = this.#store.get("exchange_key", r.target);
    const at = k && this.#at(k);
    if (!k || !at || k.state !== "usable" || k.data.role !== "trade") return "这把交易密钥不能用了";
    let opened: unknown;
    try {
      const bound = await this.#binding(k);
      opened = await this.#seal.open(sealed!, bound);
    } catch {
      return "签名的内容打不开，请再试一次";
    }
    const signer = at.checks.signedBy(opened, r.signed_at);
    if (signer === null || !this.signs(k.id, signer)) return "签名用的不是这把密钥";
    try {
      await at.checks.check(opened as SignedQuery, at.net);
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
    const k = this.#store.the("exchange_key", id);
    const use = this.#store.get("key_use", id);
    const most = k.data.idle_days;
    if (k.state !== "usable" || use === null || !most) return null;
    const days = Math.floor((this.#store.now().getTime() - Date.parse(use.data.used_at)) / DAY);
    return { days, most };
  }
  /** Finds the trade keys the exchange will soon stop. */
  remind(): void {
    for (const use of this.#store.all("key_use", "recent")) {
      const idle = this.idle(use.id);
      if (idle && idle.days >= idle.most - DAYS_LEFT) this.#store.move(use, "UNUSED");
    }
  }

  #died(k: Key, why: string): void {
    this.#store.move(k, "EXCHANGE_REFUSED", {}, { reason: why });
  }

  /** Asks the exchange about the keys the engine can ask with; no answer changes nothing. */
  async recheck(): Promise<void> {
    for (const k of this.#store.all("exchange_key", "usable"))
      try {
        const key = await this.#open(k);
        const at = this.#at(k);
        if (key === null || at === null) continue;
        const [proof] = await this.#proofOf(at, key);
        await at.checks.check(proof, at.net);
      } catch (e) {
        if (e instanceof KeyRefused) this.#died(k, e.message);
        else log.warn(`key ${k.id}: ${nameOf(e)}`);
      }
  }
}
/** Whether it is a key as the service's form has it typed. */
function typed(key: unknown, fields: string[]): boolean {
  if (typeof key !== "object" || key === null) return false;
  return Object.keys(key).sort().join() === [...fields].sort().join();
}
