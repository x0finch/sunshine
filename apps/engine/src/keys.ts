// The key library. A read-only key is kept as the phone sealed it and opened only to read; a trade
// key never comes here: the phone proves it with one signed question the engine passes on.
import { createHash } from "node:crypto";
import type { VenueKey } from "@sunshine/shared/algorithms";
import { keysOf, type StrategyManifest, type VenueManifest } from "@sunshine/shared/package";
import {
  keyBinding,
  type Keys as Chosen,
  type OwnerRequest,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Notices } from "./notify.ts";
import type { Seal } from "./seal.ts";
import type { Store } from "./store.ts";
import type { KeyData, Role, Thing } from "./things.ts";
import { cut, logger, messageOf, nameOf, NoAnswer } from "./util.ts";
import type { GetVenue, Venue } from "./venue.ts";

const log = logger("engine.keys");
const ROLES: [Role, string][] = [
  ["trade", "交易"],
  ["read", "只读"],
];
type Key = Thing<"exchange_key">;
type AddKey = Extract<OwnerRequest, { kind: "add_key" }>;
type Found = Partial<KeyData>;

const fingerprint = (id: string): string => createHash("sha256").update(id).digest("hex");
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export class Keys {
  readonly #store: Store;
  readonly #seal: Seal;
  readonly #notices: Notices;
  readonly #venue: GetVenue;
  /** Why a key cannot go, with those that go too: what still uses it. Set by the engine. */
  used: (id: string, going: Set<string>) => string = () => "";
  /** Tells the strategies on a key that it changed, and gives their names. Set by the engine. */
  changed: (id: string) => string[] = () => [];

  constructor(store: Store, seal: Seal, notices: Notices, venue: GetVenue) {
    this.#store = store;
    this.#seal = seal;
    this.#notices = notices;
    this.#venue = venue;
  }

  #report(k: Key): void {
    const { name, role, venue, account, account_name, main, label, reason } = k.data;
    const shown = { name, role, venue, account, account_name, main, label, reason };
    this.#store.report("key", { id: k.id, state: k.state, ...shown });
  }

  // Adding.

  /** Takes a key in after the venue said what it is. Returns why not, or an empty text. */
  async add(r: AddKey, sealed: Sealed | null): Promise<string> {
    const store = this.#store;
    let k = store.get("exchange_key", r.target);
    if (k !== null && k.state !== "checking") return k.state === "usable" ? "" : k.data.reason;
    k ??= store.create("exchange_key", r.target, {
      ...{ name: r.name, role: r.role, venue: r.venue },
      ...{ account: "", account_name: "", main: false, label: "", reason: "", sealed: null },
    });
    let why = k.data.name ? this.#taken(k.data.name, k.id) : "";
    let found: Found = {};
    try {
      if (!why) [why, found] = await this.check(k, r, sealed);
    } catch (e) {
      log.warn(`key ${k.id}: ${e instanceof NoAnswer ? messageOf(e) : nameOf(e)}`);
      why = "交易所包看不懂这把密钥的回应";
      if (e instanceof NoAnswer)
        why = /does not run|no approved version/.test(e.message)
          ? "交易所包不能用，先换一个版本"
          : "交易所没有回应，请重新添加";
    }
    store.tx(() => {
      if (why) store.move(k, "REFUSED", {}, { reason: why, sealed: null });
      else store.move(k, "CONFIRMED", {}, found);
      this.#report(k);
    });
    return why;
  }

  /** Whose key it is, or that the venue refuses it for good. Anything else is no answer. */
  async #who(venue: Venue, raw: unknown): Promise<Record<string, unknown>> {
    const said = await venue.askFor("readIdentity", raw);
    if ("unknown" in said)
      throw new NoAnswer(`the venue said ${String(said.unknown).slice(0, 80)} of the key`);
    return said;
  }

  #taken(name: string, id: string): string {
    const same = this.#store
      .all("exchange_key", "checking", "usable")
      .some((k) => k.id !== id && k.data.name === name);
    return same ? `已经有一把叫“${name}”了，换个名字` : "";
  }

  /** Why it may not come in, or what the venue says of it. */
  async check(k: Key, r: AddKey, sealed: Sealed | null): Promise<[why: string, found: Found]> {
    const { role } = k.data;
    const venue = await this.#venue(k.data.venue);
    let opened: Record<string, string>;
    try {
      opened = (await this.#seal.open(sealed!, await this.#binding(k))) as Record<string, string>;
    } catch {
      return ["密钥的内容打不开，请重新添加", {}];
    }
    const { identity } = venue.manifest as VenueManifest;
    const { algorithm } = venue;
    const wanted = role === "read" ? algorithm.fields.map((f) => f.name) : algorithm.headers;
    const wrong = `${role === "read" ? "密钥" : "签名"}的格式不对，请重新添加`;
    if (Object.keys(opened).sort().join() !== [...wanted].sort().join()) return [wrong, {}];
    let id: string, raw: unknown;
    if (role === "read") {
      id = opened.key!;
      raw = await venue.read(identity, {}, opened);
    } else {
      if (opened[algorithm.stamp] !== r.signed_at) return [wrong, {}];
      id = opened[algorithm.id]!;
      raw = await venue.fetch(identity, opened);
    }
    const said = await this.#who(venue, raw);
    if (said.refused) return [cut(said.refused, 200), {}];
    const may = new Set(said.can as string[]);
    if (role === "read" && !(may.size === 1 && may.has("read")))
      return ["这把密钥不只能读，请换一把只读的", {}];
    if (role === "trade") {
      if (may.has("withdraw")) return ["这把密钥可以提币，请去掉提币权限", {}];
      if (!may.has("trade")) return ["这把密钥不能交易", {}];
      if (!said.bound) return ["这把密钥没有绑定 IP，请绑定引擎的出口 IP", {}];
    }
    const mark = fingerprint(id);
    for (const other of this.#store.all("exchange_key", "usable", "dead"))
      if (other.data.mark === mark && other.data.role === role)
        return [`密钥库里已经有这把了，叫“${other.data.name}”`, {}];
    const label = text(said.label).trim().slice(0, 40);
    const account = String(said.account);
    return [
      "",
      {
        name: k.data.name || this.#name(label, k),
        account,
        account_name: this.#accountName(venue.manifest.id, account),
        main: Boolean(said.main),
        label,
        mark,
        sealed: role === "read" ? sealed : null,
      },
    ];
  }

  /** Bound to this key's own entry, so a sealed key cannot be moved to another role. */
  #binding(k: Key) {
    return keyBinding({ target: k.id, role: k.data.role, venue: k.data.venue });
  }

  /** For a key the owner did not name: the venue's own name, or its role and a number. */
  #name(label: string, k: Key): string {
    if (label && !this.#taken(label, k.id)) return label;
    const role = ROLES.find(([r]) => r === k.data.role)![1];
    let n = 1;
    while (this.#taken(`${role} ${n}`, k.id)) n++;
    return `${role} ${n}`;
  }

  #accountName(venue: string, account: string): string {
    return this.#of(venue, account)[0]?.data.account_name ?? "";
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

  async readKey(id: string | null): Promise<VenueKey | null> {
    const k = id === null ? null : this.#store.get("exchange_key", id);
    if (k === null || k.state !== "usable" || k.data.sealed === null) return null;
    return (await this.#seal.open(k.data.sealed, await this.#binding(k))) as VenueKey;
  }

  /** What the owner calls the account, or its number at the venue. */
  accountName(id: string): string {
    const k = this.#store.get("exchange_key", id);
    return k === null ? "" : k.data.account_name || k.data.account;
  }

  /** A usable read-only key of the same account, other than these. */
  another(id: string | null, besides: Set<string>): string | null {
    const k = id === null ? null : this.#store.get("exchange_key", id);
    if (k === null) return null;
    const found = this.#of(k.data.venue, k.data.account).find(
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
  problem(m: Pick<StrategyManifest, "keys" | "venue">, chosen: Chosen): string {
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
      if (k.data.venue !== m.venue) return `${word}密钥不是这个交易所的`;
      accounts.add(k.data.account);
    }
    return accounts.size > 1 ? "两把密钥要来自同一个账户" : "";
  }

  // Looking after them.

  /** A key by its id, or an account as `account:<venue>:<its number at the venue>`. */
  rename(target: string, name: string): string {
    const store = this.#store;
    const account = target.startsWith("account:");
    const keys = this.#meant(target);
    if (!keys.length) return "密钥库里没有这一项";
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

  #of(venue: string, account: string): Key[] {
    return this.#store
      .all("exchange_key", "usable", "dead")
      .filter((k) => k.data.venue === venue && k.data.account === account);
  }
  #meant(target: string): Key[] {
    if (!target.startsWith("account:")) {
      const one = this.#store.get("exchange_key", target);
      return one ? [one] : [];
    }
    const [, venue = "", ...number] = target.split(":");
    return this.#of(venue, number.join(":"));
  }

  /** A key, or every key of an account: all of them or none. */
  remove(target: string): string {
    const keys = this.#meant(target);
    if (!keys.length) return "密钥库里没有这一项";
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

  /** Asks the venue about the keys the engine can ask with; no answer changes nothing. */
  async recheck(): Promise<void> {
    for (const k of this.#store.all("exchange_key", "usable")) {
      let said: Record<string, unknown>;
      try {
        const key = await this.readKey(k.id);
        if (key === null) continue;
        const venue = await this.#venue(k.data.venue);
        said = await this.#who(venue, await venue.read(venue.manifest.identity, {}, key));
      } catch (e) {
        log.warn(`key ${k.id}: ${nameOf(e)}`);
        continue;
      }
      if (!said.refused) continue;
      const why = cut(said.refused, 200);
      this.#store.tx(() => {
        if (this.#store.move(k, "VENUE_REFUSED", {}, { reason: why }) === null) return;
        this.#report(k);
        const names = this.changed(k.id).join("、");
        const hit = names ? `。${names} 要换一把才能继续下单` : "";
        this.#notices.say("key", `密钥“${k.data.name}”失效了：${why}${hit}`, { page: "/keys" });
      });
    }
  }
}
