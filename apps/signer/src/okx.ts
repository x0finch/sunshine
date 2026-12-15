// The OKX V5 REST calls the signer needs (docs: https://www.okx.com/docs-v5/en/). Written
// here rather than taken from okx-api, which brings axios and ws into the one process that
// holds a trade key.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Env } from "./types.ts";
import type {
  OrderRef,
  PlaceResult,
  PositionRef,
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

// The venue's word for "no order with this id". OKX also gives it for a canceled order with no
// fill once that order is 2 hours old (any other order: 21 days), so it means "never placed"
// only for an order asked about within 2 hours of sending.
const ORDER_DOES_NOT_EXIST = "51603";
// OKX's General Class codes for "the service did not finish": an order sent and answered so
// may or may not exist.
const NOT_FINISHED = new Set(["50001", "50004", "50013", "50026"]);

/**
 * OKX's envelope read defensively: `code` when it is a string, and the first data row when it
 * is an object. Anything else (null, a list, a proxy's page, a row that is not an object) reads
 * as nothing, never as a throw.
 */
function envelopeOf<T>(r: unknown): { code: string | null; msg: string; row: Partial<T> | null } {
  if (typeof r !== "object" || r === null || Array.isArray(r))
    return { code: null, msg: "", row: null };
  const { code, msg, data } = r as { code?: unknown; msg?: unknown; data?: unknown };
  const first: unknown = Array.isArray(data) ? data[0] : undefined;
  return {
    code: typeof code === "string" ? code : null,
    msg: typeof msg === "string" ? msg : "",
    row:
      typeof first === "object" && first !== null && !Array.isArray(first)
        ? (first as Partial<T>)
        : null,
  };
}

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
/** OKX's answer to a key used on the other environment (contracts/okx_key_errors.json). */
export const WRONG_ENVIRONMENT = "50101";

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
  | { kind: "dead"; reason: string; code: string }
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

/** The sum of signed decimal strings, exactly; "-0" never comes out. */
export function signedSum(values: string[]): string {
  const parts = values.map((v) => {
    const negative = v.startsWith("-");
    const [i = "0", f = ""] = (negative ? v.slice(1) : v).split(".");
    return { n: BigInt(i + f) * (negative ? -1n : 1n), scale: f.length };
  });
  const scale = Math.max(0, ...parts.map((p) => p.scale));
  let total = 0n;
  for (const p of parts) total += p.n * 10n ** BigInt(scale - p.scale);
  const negative = total < 0n;
  const digits = (negative ? -total : total).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale).replace(/0+$/, "");
  const text = frac === "" ? whole : `${whole}.${frac}`;
  return negative ? `-${text}` : text;
}

export class OkxVenue implements Venue {
  private readonly base: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  private readonly creds: OkxCredentials;
  private readonly opts: OkxOptions;

  constructor(creds: OkxCredentials, opts: OkxOptions) {
    this.creds = creds;
    this.opts = opts;
    this.base = opts.baseUrl ?? "https://www.okx.com";
    this.fetch = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  /** The OKX environment this client sends to: demo trading or real funds. */
  get env(): Env {
    return this.opts.demo ? "demo" : "live";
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
    let r: unknown;
    try {
      // No reduceOnly: OKX's documentation does not confirm it for options in this account mode.
      // What holds a close to the position is the signer's own read of the venue (overVenue).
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
    const e = envelopeOf<{ ordId: string; sCode: string; sMsg: string }>(r);
    const row = e.row;
    if (e.code === "0" && row !== null && row.sCode === "0" && typeof row.ordId === "string") {
      return { kind: "sent", venueOrderId: row.ordId };
    }
    if (row !== null && typeof row.sCode === "string" && row.sCode !== "0") {
      return { kind: "refused", reason: `${row.sCode} ${row.sMsg ?? e.msg}`.trim() };
    }
    // An answer that does not say the order was refused (unreadable, "0" without a row, or the
    // service did not finish) leaves it possibly placed: asked about, never sent again blind.
    if (e.code === null || e.code === "0" || NOT_FINISHED.has(e.code)) return { kind: "unknown" };
    return { kind: "refused", reason: `${e.code} ${e.msg}`.trim() };
  }

  async query(ref: OrderRef): Promise<QueryResult> {
    const q = new URLSearchParams({ instId: ref.instrument, clOrdId: ref.clOrdId });
    let r: unknown;
    try {
      r = await this.call("GET", `/api/v5/trade/order?${q.toString()}`);
    } catch {
      return { kind: "failed" };
    }
    const e = envelopeOf<{ ordId: string; state: string; accFillSz: string; avgPx: string }>(r);
    if (e.code === ORDER_DOES_NOT_EXIST) return { kind: "absent" };
    const row = e.row;
    if (e.code !== "0" || row === null || typeof row.ordId !== "string") return { kind: "failed" };
    let filled: string;
    let avgPrice: string | null;
    try {
      filled = decimal(String(row.accFillSz ?? "")) ?? "0";
      avgPrice = decimal(String(row.avgPx ?? ""));
    } catch {
      return { kind: "failed" };
    }
    if (row.state === "live" || row.state === "partially_filled") {
      return { kind: "live", venueOrderId: row.ordId, filled, avgPrice };
    }
    if (row.state === "filled" || row.state === "canceled" || row.state === "mmp_canceled") {
      return { kind: "done", filled, avgPrice };
    }
    return { kind: "failed" };
  }

  /**
   * What the account holds on one instrument: the sum of its position rows, short as negative.
   * A row in long/short mode gives its size unsigned with `posSide`. Null when the venue did not
   * answer or answered something unreadable: the caller then refuses.
   */
  position(ref: PositionRef): Promise<string | null> {
    return this.positionOf(ref.instrument);
  }

  async positionOf(instrument: string): Promise<string | null> {
    const q = new URLSearchParams({ instId: instrument });
    let r: unknown;
    try {
      r = await this.call("GET", `/api/v5/account/positions?${q.toString()}`);
    } catch {
      return null;
    }
    const e = envelopeOf<unknown>(r);
    const rows = (r as { data?: unknown } | null)?.data;
    if (e.code !== "0" || !Array.isArray(rows)) return null;
    const sizes: string[] = [];
    try {
      for (const row of rows as { instId?: unknown; pos?: unknown; posSide?: unknown }[]) {
        if (row?.instId !== instrument) continue;
        const text = typeof row.pos === "string" ? row.pos : "";
        const negative = text.startsWith("-");
        const size = decimal(negative ? text.slice(1) : text) ?? "0";
        sizes.push(negative !== (row.posSide === "short") ? `-${size}` : size);
      }
    } catch {
      return null;
    }
    return signedSum(sizes);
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

  /**
   * The key's own permissions, bound IPs and account: `uid` is the account the key belongs
   * to, `mainUid` its main account. OKX tells a subaccount's key no subaccount name (the list
   * of names is a main-account call), so a subaccount is known by its uid. Null if unreadable.
   */
  async accountConfig(): Promise<KeyConfig | null> {
    const a = await this.keyCheck();
    return a.kind === "config" ? a.config : null;
  }

  /** The same question, telling a definite "this key cannot be used" from no answer. */
  async keyCheck(): Promise<KeyAnswer> {
    let r: unknown;
    try {
      r = await this.call<Partial<KeyConfig>>("GET", "/api/v5/account/config");
    } catch {
      return { kind: "none" };
    }
    // Any body that is not OKX's envelope (null, a list, a proxy's page) is no answer.
    if (typeof r !== "object" || r === null || Array.isArray(r)) return { kind: "none" };
    const { code, data } = r as { code?: unknown; data?: unknown };
    const first: unknown = Array.isArray(data) ? data[0] : undefined;
    const row =
      typeof first === "object" && first !== null ? (first as Partial<KeyConfig>) : undefined;
    if (code === "0" && row !== undefined) {
      return {
        kind: "config",
        config: {
          perm: row.perm ?? "",
          ip: row.ip ?? "",
          uid: row.uid ?? "",
          mainUid: row.mainUid ?? "",
          label: row.label ?? "",
          type: row.type ?? "",
          env: this.env,
        },
      };
    }
    const dead = typeof code === "string" ? DEAD_KEY_CODES.get(code) : undefined;
    return dead === undefined
      ? { kind: "none" }
      : { kind: "dead", reason: dead, code: code as string };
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
  /** The environment whose endpoint gave this answer: the key's own. */
  env?: Env;
}

/**
 * Why a key is not one of the subaccount the human named, or null. Nothing of the key, nor the
 * uid the venue reported, is in the reason.
 */
export function accountRefusal(config: KeyConfig, subaccountUid: string): string | null {
  if (config.uid === "" || config.uid === config.mainUid) return "the key is a main account's key";
  if (config.uid !== subaccountUid)
    return "the key is not of the subaccount the enable names (uid)";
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
 * subaccount's, trade, never withdraw. With the signer's egress IPs configured it must be bound
 * to exactly those: a key also bound elsewhere could trade from there. Without them the IP
 * binding is the human's choice (maintainer, 2026-12-12): a key bound to no IP is taken, and one
 * bound to some IP is refused, since the signer cannot tell that it would be let through. Nothing
 * of the key, nor any value the venue reported, is in the reason.
 */
export function libraryKeyRefusal(
  config: KeyConfig | null,
  egressIps: readonly string[] | null,
): string | null {
  if (config === null) return "OKX did not answer the key check";
  if (config.uid === "" || config.uid === config.mainUid) return "the key is a main account's key";
  const perms = listOf(config.perm);
  if (perms.includes("withdraw")) return "the key can withdraw";
  if (!perms.includes("trade")) return "the key cannot trade";
  const bound = listOf(config.ip.toLowerCase());
  if (egressIps === null || egressIps.length === 0) {
    return bound.length === 0
      ? null
      : "the key is bound to an IP, but the signer's egress IPs are not configured";
  }
  if (bound.length === 0) return "the key is not bound to an IP";
  const egress = new Set(egressIps.map((ip) => ip.toLowerCase()));
  if (bound.length !== egress.size || !bound.every((ip) => egress.has(ip))) {
    return "the key's bound IPs are not the signer's egress IPs";
  }
  return null;
}

/**
 * One trade key per enabled strategy, by its name; an order whose key is not here is refused. A
 * key the venue refused on a re-check, or of a strategy taken off, stays only to query and
 * cancel what it placed.
 */
export class VenueBook implements Venue {
  /**
   * Each strategy's key and what it may do: place, or only query and cancel what it placed.
   * One entry per strategy, so a key is never restricted without being in use.
   */
  private readonly venues = new Map<string, { venue: OkxVenue; may: "place" | "cancel" }>();
  private readonly opts: Omit<OkxOptions, "demo">;

  /** One book for both environments: each key's client sends to the environment of its key. */
  constructor(opts: Omit<OkxOptions, "demo">) {
    this.opts = opts;
  }

  venueFor(creds: OkxCredentials, env: Env): OkxVenue {
    return new OkxVenue(creds, { ...this.opts, demo: env === "demo" });
  }

  /**
   * Asks OKX about a key, live first: a demo key there gets 50101 ("APIKey does not match
   * current environment"), and only then is it asked on demo. The client returned sends to the
   * environment that answered; on no answer or another refusal it is live's.
   */
  async detect(creds: OkxCredentials): Promise<{ venue: OkxVenue; answer: KeyAnswer }> {
    const live = this.venueFor(creds, "live");
    const answer = await live.keyCheck();
    if (answer.kind !== "dead" || answer.code !== WRONG_ENVIRONMENT) return { venue: live, answer };
    const demo = this.venueFor(creds, "demo");
    return { venue: demo, answer: await demo.keyCheck() };
  }

  /** Puts `venue` in use for the strategy's orders. */
  set(strategy: string, venue: OkxVenue): void {
    this.venues.set(strategy, { venue, may: "place" });
  }

  /** Takes the strategy's key out of use: its orders are refused, queried and canceled by none. */
  delete(strategy: string): void {
    this.venues.delete(strategy);
  }

  /** The key in use for the strategy, placing or not. */
  get(strategy: string): OkxVenue | undefined {
    return this.venues.get(strategy)?.venue;
  }

  /** The strategy's key places nothing more; it still queries and cancels what is out. */
  restrict(strategy: string): void {
    const e = this.venues.get(strategy);
    if (e !== undefined) e.may = "cancel";
  }

  /** Whether the strategy has a key that may place an order. */
  has(strategy: string): boolean {
    return this.venues.get(strategy)?.may === "place";
  }

  /** Whether the strategy has a key that only queries and cancels. */
  restricted(strategy: string): boolean {
    return this.venues.get(strategy)?.may === "cancel";
  }

  async place(o: VenueOrder): Promise<PlaceResult> {
    const e = this.venues.get(o.strategy);
    if (e === undefined) return { kind: "refused", reason: `no trade key for ${o.strategy}` };
    const v = e.venue;
    if (e.may === "cancel") {
      return {
        kind: "refused",
        reason: `the trade key of ${o.strategy} may only query and cancel`,
      };
    }
    if (v.env !== o.env) {
      return {
        kind: "refused",
        reason: `the trade key of ${o.strategy} is a ${v.env} key, the order is for ${o.env}`,
      };
    }
    return v.place(o);
  }

  async query(ref: OrderRef): Promise<QueryResult> {
    const v = this.get(ref.strategy);
    return v ? v.query(ref) : { kind: "failed" };
  }

  async cancel(ref: OrderRef): Promise<void> {
    await this.get(ref.strategy)?.cancel(ref);
  }

  async position(ref: PositionRef): Promise<string | null> {
    const v = this.get(ref.strategy);
    return v === undefined ? null : v.positionOf(ref.instrument);
  }
}
