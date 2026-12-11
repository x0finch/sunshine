// The OKX V5 REST calls the signer needs (docs: https://www.okx.com/docs-v5/en/). Written
// here rather than taken from okx-api, which brings axios and ws into the one process that
// holds a trade key.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { multiplyDecimal } from "./checks.ts";
import { keyName } from "./ports.ts";
import type {
  ContractTerms,
  OrderRef,
  PlaceResult,
  QueryResult,
  Venue,
  VenueOrder,
} from "./ports.ts";

export interface OkxCredentials {
  apiKey: string;
  secret: string;
  passphrase: string;
}

export interface OkxOptions {
  baseUrl?: string;
  demo: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

interface Envelope<T> {
  code: string;
  msg: string;
  data: T[];
}

// The venue's word for "no order with this id".
const ORDER_DOES_NOT_EXIST = "51603";

// In the repository the contracts sit beside apps/; an image names their directory in
// CONTRACTS_DIR (as schema.ts reads them).
const CONTRACTS = process.env.CONTRACTS_DIR
  ? pathToFileURL(`${process.env.CONTRACTS_DIR.replace(/\/$/, "")}/`)
  : new URL(["..", "..", "..", "contracts", ""].join("/"), import.meta.url);

/**
 * OKX's error codes that say a key cannot be used (contracts/okx_key_errors.json, quoted from
 * https://www.okx.com/docs-v5/en/#error-code-rest-api-public, "API Class" and "General
 * Class"), each with the reason given. Any other code is no answer.
 */
export const DEAD_KEY_CODES: ReadonlyMap<string, string> = new Map(
  Object.entries(
    (
      JSON.parse(readFileSync(new URL("okx_key_errors.json", CONTRACTS), "utf8")) as {
        codes: Record<string, { reason: string }>;
      }
    ).codes,
  ).map(([code, c]) => [code, c.reason]),
);

/**
 * What OKX said of a key: its account and permissions, a definite word that the key cannot be
 * used (`dead`), or nothing (no answer, a timeout, an HTTP 5xx, any other error code).
 */
export type KeyAnswer =
  | { kind: "config"; config: KeyConfig }
  | { kind: "dead"; reason: string }
  | { kind: "none" };

/** OKX writes "12", "12.0" or "" for an unset average; the contracts want "12" or null. */
export function decimal(text: string): string | null {
  if (text === "") return null;
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`not a decimal: ${text}`);
  const [whole = "0", frac = ""] = text.split(".");
  const w = whole.replace(/^0+(?=\d)/, "");
  const f = frac.replace(/0+$/, "");
  return f === "" ? w : `${w}.${f}`;
}

export class OkxVenue implements Venue {
  private readonly base: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  private readonly creds: OkxCredentials;
  private readonly opts: OkxOptions;
  private readonly terms = new Map<string, ContractTerms>();

  constructor(creds: OkxCredentials, opts: OkxOptions) {
    this.creds = creds;
    this.opts = opts;
    this.base = opts.baseUrl ?? "https://www.okx.com";
    this.fetch = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  /** Base64 HMAC-SHA256 of timestamp + METHOD + path(with query) + body. */
  sign(timestamp: string, method: string, path: string, body: string): string {
    return createHmac("sha256", this.creds.secret)
      .update(timestamp + method + path + body)
      .digest("base64");
  }

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    payload?: object,
  ): Promise<Envelope<T>> {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const timestamp = this.now().toISOString();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "OK-ACCESS-KEY": this.creds.apiKey,
      "OK-ACCESS-SIGN": this.sign(timestamp, method, path, body),
      "OK-ACCESS-TIMESTAMP": timestamp,
      "OK-ACCESS-PASSPHRASE": this.creds.passphrase,
    };
    if (this.opts.demo) headers["x-simulated-trading"] = "1";
    const response = await this.fetch(this.base + path, {
      method,
      headers,
      ...(payload === undefined ? {} : { body }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status >= 500) throw new Error(`OKX ${response.status}`);
    return (await response.json()) as Envelope<T>;
  }

  async place(o: VenueOrder): Promise<PlaceResult> {
    let r: Envelope<{ ordId: string; sCode: string; sMsg: string }>;
    try {
      r = await this.call("POST", "/api/v5/trade/order", {
        instId: o.instrument,
        tdMode: "cross",
        clOrdId: o.clOrdId,
        side: o.side,
        ordType: "limit",
        px: o.price,
        sz: o.size,
      });
    } catch {
      // No answer: the order may or may not exist.
      return { kind: "unknown" };
    }
    const row = r.data[0];
    if (r.code === "0" && row !== undefined && row.sCode === "0") {
      return { kind: "sent", venueOrderId: row.ordId };
    }
    const code = row?.sCode && row.sCode !== "0" ? row.sCode : r.code;
    return { kind: "refused", reason: `${code} ${row?.sMsg || r.msg}`.trim() };
  }

  async query(ref: OrderRef): Promise<QueryResult> {
    const q = new URLSearchParams({ instId: ref.instrument, clOrdId: ref.clOrdId });
    let r: Envelope<{ ordId: string; state: string; accFillSz: string; avgPx: string }>;
    try {
      r = await this.call("GET", `/api/v5/trade/order?${q.toString()}`);
    } catch {
      return { kind: "failed" };
    }
    if (r.code === ORDER_DOES_NOT_EXIST) return { kind: "absent" };
    const row = r.data[0];
    if (r.code !== "0" || row === undefined) return { kind: "failed" };
    const filled = decimal(row.accFillSz) ?? "0";
    const avgPrice = decimal(row.avgPx);
    if (row.state === "live" || row.state === "partially_filled") {
      return { kind: "live", venueOrderId: row.ordId, filled, avgPrice };
    }
    if (row.state === "filled" || row.state === "canceled" || row.state === "mmp_canceled") {
      return { kind: "done", filled, avgPrice };
    }
    return { kind: "failed" };
  }

  async cancel(ref: OrderRef): Promise<void> {
    try {
      await this.call("POST", "/api/v5/trade/cancel-order", {
        instId: ref.instrument,
        clOrdId: ref.clOrdId,
      });
    } catch {
      // The next query shows whether the order is gone; the signer keeps asking.
    }
  }

  async mark(instrument: string): Promise<string | null> {
    const q = new URLSearchParams({ instType: "OPTION", instId: instrument });
    try {
      const response = await this.fetch(`${this.base}/api/v5/public/mark-price?${q.toString()}`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const r = (await response.json()) as Envelope<{ markPx: string }>;
      return r.code === "0" && r.data[0] ? decimal(r.data[0].markPx) : null;
    } catch {
      return null;
    }
  }

  async contractTerms(instrument: string): Promise<ContractTerms | null> {
    const cached = this.terms.get(instrument);
    if (cached !== undefined) return cached;
    const q = new URLSearchParams({ instType: instrumentType(instrument), instId: instrument });
    try {
      const response = await this.fetch(`${this.base}/api/v5/public/instruments?${q.toString()}`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const r = (await response.json()) as Envelope<{
        ctVal: string;
        ctMult: string;
        expTime?: string;
      }>;
      const row = r.code === "0" ? r.data[0] : undefined;
      const ctVal = row ? decimal(row.ctVal) : null;
      const ctMult = row ? decimal(row.ctMult) : null;
      if (row === undefined || ctVal === null || ctMult === null) return null;
      // Milliseconds since the epoch; empty for an instrument that does not expire.
      const exp = row.expTime ?? "";
      if (exp !== "" && !/^\d{1,16}$/.test(exp)) return null;
      const terms = {
        size: multiplyDecimal(ctVal, ctMult),
        expiresAt: exp === "" ? null : new Date(Number(exp)),
      };
      // Contract terms do not change for an instrument's life.
      this.terms.set(instrument, terms);
      return terms;
    } catch {
      return null;
    }
  }

  /**
   * The key's own permissions, bound IPs and account (docs/findings.md): `uid` is the account
   * the key belongs to, `mainUid` its main account. Null if unreadable.
   */
  async accountConfig(): Promise<KeyConfig | null> {
    const a = await this.keyCheck();
    return a.kind === "config" ? a.config : null;
  }

  /** The same question, telling a definite "this key cannot be used" from no answer. */
  async keyCheck(): Promise<KeyAnswer> {
    let r: Envelope<Partial<KeyConfig>>;
    try {
      r = await this.call<Partial<KeyConfig>>("GET", "/api/v5/account/config");
    } catch {
      return { kind: "none" };
    }
    const row = r.data?.[0];
    if (r.code === "0" && row !== undefined) {
      return {
        kind: "config",
        config: {
          perm: row.perm ?? "",
          ip: row.ip ?? "",
          uid: row.uid ?? "",
          mainUid: row.mainUid ?? "",
          label: row.label ?? "",
          type: row.type ?? "",
        },
      };
    }
    const dead = DEAD_KEY_CODES.get(String(r.code));
    return dead === undefined ? { kind: "none" } : { kind: "dead", reason: dead };
  }
}

/** Why a trade key must not be used, or null: it may trade, never withdraw, only from bound IPs. */
export interface KeyConfig {
  perm: string;
  ip: string;
  uid: string;
  mainUid: string;
  /** The note the human gave the key at OKX; shown, never checked. */
  label?: string;
  /** OKX's account type: 0 main account, 1 standard subaccount, others managed or custody. */
  type?: string;
}

/**
 * Why a key is not one of the manifest's subaccount, or null. Nothing of the key, nor the uid
 * the venue reported, is in the reason.
 */
export function accountRefusal(config: KeyConfig, subaccountUid: string): string | null {
  if (config.uid === "" || config.uid === config.mainUid) return "the key is a main account's key";
  if (config.uid !== subaccountUid) return "the key is not of the manifest's subaccount (uid)";
  return null;
}

export function tradeKeyRefusal(config: KeyConfig | null, subaccountUid?: string): string | null {
  if (config === null) return "OKX did not answer the key check";
  const perms = config.perm.split(",").map((p) => p.trim());
  if (perms.includes("withdraw")) return "the key can withdraw";
  if (!perms.includes("trade")) return "the key cannot trade";
  if (config.ip.trim() === "") return "the key is not bound to an IP";
  if (subaccountUid !== undefined) return accountRefusal(config, subaccountUid);
  return null;
}

/** A comma-separated list as OKX writes `perm` and `ip`: trimmed, no empty entries, no repeats. */
export const listOf = (text: string): string[] => [
  ...new Set(
    text
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p !== ""),
  ),
];

/**
 * Why a key sealed to the signer must not enter the key library, or null. It must be a
 * subaccount's, trade, never withdraw, and be bound to exactly the IPs the signer leaves from:
 * a key also bound elsewhere could trade from there. Nothing of the key, nor any value the venue
 * reported, is in the reason.
 */
export function libraryKeyRefusal(
  config: KeyConfig | null,
  egressIps: readonly string[],
): string | null {
  if (config === null) return "OKX did not answer the key check";
  if (config.uid === "" || config.uid === config.mainUid) return "the key is a main account's key";
  const perms = listOf(config.perm);
  if (perms.includes("withdraw")) return "the key can withdraw";
  if (!perms.includes("trade")) return "the key cannot trade";
  const bound = listOf(config.ip.toLowerCase());
  if (bound.length === 0) return "the key is not bound to an IP";
  const egress = new Set(egressIps.map((ip) => ip.toLowerCase()));
  if (bound.length !== egress.size || !bound.every((ip) => egress.has(ip))) {
    return "the key's bound IPs are not the signer's egress IPs";
  }
  return null;
}

/** OKX's instType from an instrument id: options end in -C or -P, swaps in -SWAP. */
export function instrumentType(instrument: string): "OPTION" | "SWAP" | "FUTURES" {
  if (/-[CP]$/.test(instrument)) return "OPTION";
  return instrument.endsWith("-SWAP") ? "SWAP" : "FUTURES";
}

/**
 * One trade key per subaccount (version 1) or per subaccount and slot (version 2, `keyName`);
 * an order whose key is not here is refused.
 */
export class VenueBook implements Venue {
  private readonly venues = new Map<string, OkxVenue>();
  /** Keys kept only to query and cancel what they placed: nothing new goes out with them. */
  private readonly cancelOnly = new Set<string>();
  private readonly publicVenue: OkxVenue;
  private readonly opts: OkxOptions;

  constructor(opts: OkxOptions) {
    this.opts = opts;
    this.publicVenue = new OkxVenue({ apiKey: "", secret: "", passphrase: "" }, opts);
  }

  venueFor(creds: OkxCredentials): OkxVenue {
    return new OkxVenue(creds, this.opts);
  }

  /** `name` is a key name: a subaccount, or `keyName(subaccount, slot)`. */
  set(name: string, venue: OkxVenue): void {
    this.venues.set(name, venue);
    this.cancelOnly.delete(name);
  }

  /** Takes the key of `name` out of use: its orders are refused, queried and canceled by none. */
  delete(name: string): void {
    this.venues.delete(name);
    this.cancelOnly.delete(name);
  }

  /** The key of `name` places nothing more; it still queries and cancels what is out. */
  restrict(name: string): void {
    if (this.venues.has(name)) this.cancelOnly.add(name);
  }

  /** Whether `name` has a key that may place an order. */
  has(name: string): boolean {
    return this.venues.has(name) && !this.cancelOnly.has(name);
  }

  /** Whether `name` has a key that only queries and cancels. */
  restricted(name: string): boolean {
    return this.cancelOnly.has(name);
  }

  async place(o: VenueOrder): Promise<PlaceResult> {
    const name = keyName(o.subaccount, o.slot);
    const v = this.venues.get(name);
    if (v !== undefined && this.cancelOnly.has(name)) {
      return { kind: "refused", reason: `the trade key for ${name} may only query and cancel` };
    }
    return v ? v.place(o) : { kind: "refused", reason: `no trade key for ${name}` };
  }

  async query(ref: OrderRef): Promise<QueryResult> {
    const v = this.venues.get(keyName(ref.subaccount, ref.slot));
    return v ? v.query(ref) : { kind: "failed" };
  }

  async cancel(ref: OrderRef): Promise<void> {
    await this.venues.get(keyName(ref.subaccount, ref.slot))?.cancel(ref);
  }

  mark(instrument: string): Promise<string | null> {
    return this.publicVenue.mark(instrument);
  }

  contractTerms(instrument: string): Promise<ContractTerms | null> {
    return this.publicVenue.contractTerms(instrument);
  }
}
