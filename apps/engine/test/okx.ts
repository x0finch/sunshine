// A stand-in for OKX that checks what the real one checks: the signature over the exact bytes, the
// 30 seconds, expTime. Run by itself it serves the rehearsal in a browser.
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer, text } from "node:stream/consumers";
import type { VenueKey } from "@sunshine/venues/request";

type Row = Record<string, string>;
type Headers = IncomingMessage["headers"];
interface Answer {
  code: string;
  msg: string;
  data: Row[];
}
export const typed = (key: string, secret: string, passphrase: string): VenueKey => ({
  key,
  secret,
  passphrase,
});
export const TRADE = typed("trade-key", "trade-secret", "trade-pass");
export const READ = typed("read-key", "read-secret", "read-pass");

const HOUR = 3_600_000;
/** The day so many from now, as OKX writes it in an option's name. */
export const inDays = (days: number): string =>
  new Date(Date.now() + days * 24 * HOUR).toISOString().slice(2, 10).replaceAll("-", "");
/** The names of every option of a family. */
const listed = (family: string): string[] =>
  [3, 10, 13, 30, 60].flatMap((d) =>
    Array.from({ length: 21 }, (_, i) => 80_000 + i * 2000).flatMap((k) =>
      ["C", "P"].map((right) => `${family}-${inDays(d)}-${k}-${right}`),
    ),
  );
/** Roughly what a delta is: half at the money, less the farther out. */
const delta = (spot: number, strike: number, right: string): number => {
  const call = Math.min(0.99, Math.max(0.01, 0.5 + ((spot - strike) / spot) * 2));
  return right === "C" ? call : call - 1;
};
export const expiries = (): string[] => [3, 10, 30, 90].map(inDays);

const ok = (...data: Row[]): Answer => ({ code: "0", msg: "", data });
const no = (code: string, msg = ""): Answer => ({ code, msg, data: [] });

/** As long as OKX's are: a short one once hid that it did not fit its button. */
export const ACCOUNT = "648112903377105518";
export class Okx {
  spot = 100_000;
  vol = 0.5;
  /** The index at 09:00 UTC: today, null for as it is now, and on every day before. */
  nine: number | null = null;
  usual = 100_000;
  /** The price at Deribit at any time. */
  index: (at: number) => number = () => 100_000;
  /** Deribit's volatility index in percent, and the mood; null: neither answers. */
  dvol: ((at: number) => number) | null = () => 50;
  mood: [value: number, name: string] | null = [40, "Fear"];
  /** How much the best price of a book takes; the one after it takes 1000. */
  depth = 1000;
  /** How far the bids in the list of all options stand above their asks. */
  crossed = -0.002;
  /** What each option held has gained. */
  gained = "0";
  /** How the next orders are treated: fill, no_fill, refuse, expired, or an answer lost after
   * (lost_filled, lost_unfilled) or before (lost_absent) the order took effect. */
  mode = "fill";
  lookups_fail = false;
  /** How often an order was looked up. */
  looked = 0;
  /** Calls of the dead-man's switch, and whether it answers them with an error. */
  beats = 0;
  beats_fail = false;
  sent: { path: string; body: string; headers: Headers }[] = [];
  orders = new Map<string, Row>();
  positions = new Map<string, number>();
  /** What is held with a margin of its own. */
  isolated = new Map<string, number>();
  /** The account as OKX describes it: spot mode is 1. */
  account: Row = {
    ...{ acctLv: "2", posMode: "net_mode", opAuth: "1", uid: ACCOUNT, mainUid: ACCOUNT },
  };
  /** Equity by coin: the amount and what it is worth in dollars. */
  equity: Record<string, [amount: string, usd: string]> = { BTC: ["0.02", "2000"] };
  /** What differs from key to key: what it may do, the IPs it is bound to, its account. */
  keys: Record<string, Row> = {
    [TRADE.key!]: { perm: "read_only,trade", ip: "10.0.0.1", label: "phone" },
    [READ.key!]: { perm: "read_only", ip: "", label: "engine" },
  };
  /** The coin every option settles in; empty: its own. */
  settles = "";
  /** An instrument it does not have, and whether it leaves out what one is made of. */
  unknown = "";
  broken = false;
  /** What OKX answers to any question about the account instead, such as that it is busy. */
  account_code = "0";
  /** Keys deleted at the venue. */
  gone: string[] = [];
  known = [TRADE, READ];
  telegram: string[] = [];
  /** What came for the owner's phone, as Apple is given it. */
  pushed: { authorization: string; body: string }[] = [];
  /** Milliseconds this clock is ahead of the real one. */
  ahead = 0;
  url = "";
  readonly #server: Server = createServer((q, r) => void this.#serve(q, r));

  async up(port = 0): Promise<this> {
    await new Promise<void>((done) => this.#server.listen(port, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }
  close(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }
  add(key: VenueKey, like: Row): void {
    this.known.push(key);
    this.keys[key.key!] = { ...like };
  }

  async #serve(q: IncomingMessage, r: ServerResponse): Promise<void> {
    const answer = (value: unknown, status = 200): void => {
      r.writeHead(status, { "content-type": "application/json" });
      r.end(JSON.stringify(value));
    };
    const path = q.url!;
    if (path === "/beat") {
      this.beats++;
      return answer({}, this.beats_fail ? 500 : 200);
    }
    if (path.startsWith("/fng/")) {
      if (this.mood === null) return answer({}, 503);
      const [value, value_classification] = this.mood;
      return answer({ data: [{ value: String(value), value_classification }] });
    }
    if (path.startsWith("/api/v2/public/get_tradingview_chart_data"))
      return answer(this.#chart(new URL(path, "http://deribit").searchParams));
    if (path.startsWith("/api/v2/public/get_volatility_index_data")) {
      if (this.dvol === null) return answer({}, 503);
      return answer(this.#volatility(new URL(path, "http://deribit").searchParams));
    }
    if (q.method === "GET") return answer(this.#get(path, q.headers));
    if (path.startsWith("/push/")) {
      const body = (await buffer(q)).toString("base64");
      this.pushed.push({ authorization: q.headers.authorization!, body });
      return answer({}, 201);
    }
    const body = await text(q);
    if (path.startsWith("/bot")) {
      this.telegram.push((JSON.parse(body) as { text: string }).text);
      return answer({ ok: true });
    }
    if (path === "/control") {
      Object.assign(this, JSON.parse(body));
      return answer({ sent: this.sent.length, telegram: this.telegram, pushed: this.pushed });
    }
    const said = this.#post(path, body, q.headers);
    if (said === null) q.socket.destroy();
    else answer(said);
  }

  #now(): number {
    return Date.now() + this.ahead;
  }

  /** Who signed this, or the venue's code for why not. */
  #who(h: Headers, method: string, path: string, body: string): [key: string, code: string] {
    const known = this.known.find((k) => k.key === h["ok-access-key"]);
    if (!known || this.gone.includes(known.key!)) return ["", "50111"];
    const stamp = String(h["ok-access-timestamp"]);
    const mac = createHmac("sha256", known.secret!).update(stamp + method + path + body);
    if (mac.digest("base64") !== h["ok-access-sign"]) return ["", "50113"];
    if (h["ok-access-passphrase"] !== known.passphrase) return ["", "50105"];
    if (Math.abs(this.#now() - Date.parse(stamp)) > 30_000) return ["", "50102"];
    return [known.key!, ""];
  }

  /** As Deribit does: at most 5000 candles, the last ones. */
  #chart(q: URLSearchParams): unknown {
    const [from, to] = [Number(q.get("start_timestamp")), Number(q.get("end_timestamp"))];
    const last = Math.floor(Math.min(to, this.#now()) / HOUR);
    const first = Math.max(Math.ceil(from / HOUR), last - 4999);
    const ticks = Array.from({ length: last - first + 1 }, (_, i) => (first + i) * HOUR);
    const close = ticks.map((at) => this.index(Math.min(at + HOUR, this.#now())));
    return { result: { ticks, open: ticks.map(this.index), close, status: "ok" } };
  }
  /** As Deribit does: at most 1000 rows, the last ones, and where to go on before them. */
  #volatility(q: URLSearchParams): unknown {
    const [from, to] = [Number(q.get("start_timestamp")), Number(q.get("end_timestamp"))];
    const last = Math.floor(Math.min(to, this.#now()) / HOUR) * HOUR;
    const rows = Math.min(1000, Math.floor((last - from) / HOUR) + 1);
    const data = Array.from({ length: Math.max(0, rows) }, (_, i) => {
      const vol = this.dvol!(last - (rows - 1 - i) * HOUR);
      return [last - (rows - 1 - i) * HOUR, vol, vol, vol, vol];
    });
    const first = last - rows * HOUR;
    return { result: { data, continuation: first >= from ? first : null } };
  }

  #get(full: string, headers: Headers): Answer {
    const url = new URL(full, "http://okx");
    const q = Object.fromEntries(url.searchParams);
    const path = url.pathname;
    if (path === "/api/v5/market/index-tickers")
      return ok({ instId: q.instId!, idxPx: String(this.spot) });
    if (path === "/api/v5/market/tickers")
      return ok(
        ...listed(q.instFamily!).map((instId) => {
          const [, , , strike, right] = instId.split("-");
          const inside = right === "C" ? this.spot - Number(strike) : Number(strike) - this.spot;
          const ask = Math.max(0, inside) / this.spot + 0.05;
          return { instId, askPx: ask.toFixed(4), bidPx: (ask + this.crossed).toFixed(4) };
        }),
      );
    if (path === "/api/v5/public/opt-summary") {
      const base = Math.floor(this.spot / 5000) * 5000;
      return ok(
        ...expiries().flatMap((day, i) =>
          [-3, -2, -1, 0, 1, 2, 3].flatMap((k) =>
            ["C", "P"].map((right) => ({
              instId: `BTC-USD-${day}-${base + k * 5000}-${right}`,
              deltaBS: delta(this.spot, base + k * 5000, right).toFixed(4),
              markVol: (this.vol + Math.abs(k) * 0.02 + (3 - i) * 0.03).toFixed(4),
            })),
          ),
        ),
      );
    }
    const ask = (): number => {
      const strike = Number(q.instId!.split("-")[3]);
      return Math.max(0, this.spot - strike) / this.spot + 0.05;
    };
    if (path === "/api/v5/market/ticker")
      return ok({
        instId: q.instId!,
        askPx: ask().toFixed(4),
        bidPx: (ask() - 0.002).toFixed(4),
      });
    if (path === "/api/v5/public/mark-price")
      return ok({ instId: q.instId!, markPx: (ask() - 0.001).toFixed(4) });
    if (path === "/api/v5/market/books") {
      const level = (price: number, size: number): string[] => [price.toFixed(4), `${size}`];
      const asks = [level(ask(), this.depth), level(ask() + 0.001, 1000)];
      const bids = [level(ask() - 0.002, this.depth), level(ask() - 0.003, 1000)];
      return ok({ asks, bids } as unknown as Row);
    }
    if (path === "/api/v5/market/history-index-candles") {
      const now = Math.floor(this.#now() / HOUR) * HOUR;
      const day = (at: number): number => Math.floor(at / 24 / HOUR);
      const rows = Array.from({ length: Number(q.limit) }, (_, i) => {
        const at = Number(q.after ?? now + HOUR) - (i + 1) * HOUR;
        return [`${at}`, `${day(at) === day(now) ? (this.nine ?? this.spot) : this.usual}`];
      });
      return ok(...(rows as unknown as Row[]));
    }
    if (path === "/api/v5/public/instruments") {
      const named = (instId: string): Row => {
        const live = { instId, state: "live" };
        if (instId === "BTC-USDT-SWAP")
          return {
            ...{ ...live, instType: "SWAP", settleCcy: "USDT", ctVal: "0.01", ctMult: "1" },
            ...{ ctValCcy: "BTC", lotSz: "0.01", minSz: "0.01", tickSz: "0.1" },
          };
        if (instId === "BTC-USDT")
          return {
            ...{ ...live, instType: "SPOT", lotSz: "0.00000001", minSz: "0.00001", tickSz: "0.1" },
          };
        const [coin, , , stk, optType] = instId.split("-") as [
          string,
          string,
          string,
          string,
          string,
        ];
        return {
          ...{ instId, stk, optType, state: "live", lotSz: "1", minSz: "1", tickSz: "0.0001" },
          ...{ settleCcy: this.settles || coin, ctVal: "1", ctMult: "0.01" },
          ...{ instType: "OPTION", ctValCcy: coin },
        };
      };
      if (q.instId && q.instId === this.unknown) return no("51001", "Instrument ID doesn't exist.");
      if (q.instId && this.broken) return ok({ ...named(q.instId), lotSz: "?" });
      if (q.instId) return ok(named(q.instId));
      return ok(...listed(q.instFamily!).map(named));
    }
    const [who, code] = this.#who(headers, "GET", full, "");
    if (!who) return no(code, "auth");
    if (path === "/api/v5/account/config")
      return this.account_code === "0"
        ? ok({ ...this.account, ...this.keys[who] })
        : no(this.account_code);
    if (path === "/api/v5/account/balance") {
      const details = Object.entries(this.equity).map(([ccy, [eq, eqUsd]]) => ({
        ccy,
        eq,
        availBal: eq,
        eqUsd,
      }));
      return ok({ details } as unknown as Row);
    }
    if (path === "/api/v5/account/positions") {
      if (this.account_code !== "0") return no(this.account_code);
      const rows = (mgnMode: string, positions: Map<string, number>) =>
        [...positions].map(([id, n]) => [id, n, mgnMode] as const);
      const held = [...rows("cross", this.positions), ...rows("isolated", this.isolated)].filter(
        ([id, n]) => n && (!q.instId || q.instId === id),
      );
      return ok(
        ...held.map(([instId, pos, mgnMode]) => ({
          mgnMode,
          ...{ instId, pos: String(pos), posSide: "net" },
          ...{ avgPx: "0.03", markPx: "0.0491234567890123", upl: this.gained },
        })),
      );
    }
    if (path === "/api/v5/trade/order") {
      this.looked++;
      if (this.lookups_fail) return no("50001", "Service temporarily unavailable");
      const order = this.orders.get(q.clOrdId!);
      return order ? ok(order) : no("51603", "Order does not exist");
    }
    return no("50000", path);
  }

  /** Null: the connection drops with nothing said. */
  #post(path: string, body: string, headers: Headers): Answer | null {
    this.sent.push({ path, body, headers });
    const [who, code] = this.#who(headers, "POST", path, body);
    if (who !== TRADE.key) return no(code || "50120", "this key cannot trade");
    if (this.mode === "expired" || this.#now() > Number(headers.exptime ?? Infinity))
      return no("50102", "Timestamp request expired");
    if (this.mode === "lost_absent") return null;
    const o = JSON.parse(body) as Row;
    const refuse = (sCode: string, sMsg: string): Answer => ({
      code: "1",
      msg: "",
      data: [{ sCode, sMsg }],
    });
    const spot = o.instId!.split("-").length === 2;
    const mode = this.account.acctLv!;
    const isolated = o.tdMode === "isolated" && !spot && mode !== "1";
    if (!isolated && o.tdMode !== (mode === "1" || (spot && mode === "2") ? "cash" : "cross"))
      return refuse("51000", "tdMode error");
    const hedged = this.account.posMode === "long_short_mode" && o.instId!.endsWith("-SWAP");
    if (hedged !== (o.posSide !== undefined)) return refuse("51000", "posSide error");
    if (this.mode === "refuse") return refuse("51008", "Insufficient balance");
    const filled = this.mode !== "no_fill" && this.mode !== "lost_unfilled";
    if (filled && spot) {
      const [coin] = o.instId!.split("-") as [string];
      const [eq, usd] = this.equity[coin] ?? ["0", "0"];
      this.equity[coin] = [String(Number(eq) + Number(o.sz) * (o.side === "buy" ? 1 : -1)), usd];
    } else if (filled) {
      const change = Number(o.sz) * (o.side === "buy" ? 1 : -1);
      const held = isolated ? this.isolated : this.positions;
      held.set(o.instId!, (held.get(o.instId!) ?? 0) + change);
    }
    const ordId = String(this.sent.length);
    this.orders.set(o.clOrdId!, {
      ...{ instId: o.instId!, ordId, state: filled ? "filled" : "canceled" },
      ...{ accFillSz: filled ? o.sz! : "0", avgPx: filled ? o.px! : "" },
    });
    if (this.mode === "lost_filled" || this.mode === "lost_unfilled") return null;
    return ok({ ordId, clOrdId: o.clOrdId!, sCode: "0", sMsg: "" });
  }
}

if (import.meta.main) console.log((await new Okx().up(Number(process.argv[2]))).url);
