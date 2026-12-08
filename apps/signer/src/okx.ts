// The four OKX V5 REST calls the signer needs (docs: https://www.okx.com/docs-v5/en/). Written
// here rather than taken from okx-api, which brings axios and ws into the one process that
// holds a trade key.
import { createHmac } from "node:crypto";
import type { OrderRef, PlaceResult, QueryResult, Venue, VenueOrder } from "./ports.ts";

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
}
