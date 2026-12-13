// A fake OKX V5 for the local rehearsal: accepts signed orders for the options it lists, refuses
// any other instrument id as OKX does, fills each order on its second query,
// and answers the reads a strategy's gate makes (contract terms, book, mark, delta, index,
// equity, positions). Each throwaway key names an account: `sim-trade-<x>` trades on account
// <x>, `sim-read-<x>` reads it, so every strategy in the run has a book of its own. A `sim-`
// key is a demo trading key and a `live-` key a live one: as OKX does, each answers only on its
// own environment (the demo header or none) and gets 50101 on the other.
import http from "node:http";

const orders = new Map(); // clOrdId -> order
const positions = new Map(); // account -> Map(instId -> signed contracts)
let seq = 0;
const log = (...a) => console.log(new Date().toISOString(), "fake-okx", ...a);

// The options every strategy in the run trades, as `arb.hosted.fake_okx.rehearsal_options`
// names them for the hosted node's reads: puts struck at 90000 and 100000, expiring 14 days
// from today. The remote strategy and the agent's hosted one trade the one at 100000; the
// option seller, started from its template, picks the one at 90000 (the index is above its
// average there too).
const day = new Date(Date.now() + 14 * 86400e3);
const yymmdd = day.toISOString().slice(2, 10).replaceAll("-", "");
const STRIKES = { "90000": "-0.2", "100000": "-0.5" }; // strike -> delta
const OPTIONS = Object.keys(STRIKES).map((k) => `BTC-USD-${yymmdd}-${k}-P`);
const expTime = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 8);
const BID = "0.015";
const ASK = "0.016";
const MARK = "0.0155";
// The option seller sizes from its equity: 0.01 BTC sells one contract. Every other account
// holds 1 BTC.
const EQUITY = { sma: "0.01" };
// What OKX answers for an instrument id it does not list, such as one with the framework's
// venue suffix: a stand-in that accepted any id let such a bug through once.
const UNKNOWN = { code: "51001", msg: "Instrument ID does not exist", data: [] };
// The position the old app left on the seller's subaccount: one put sold before the seller
// started from its template, which takes it over on its first start (#77).
positions.set("sma", new Map([[OPTIONS[0], -1]]));

const option = (instId) => ({
  instType: "OPTION", instId, instFamily: "BTC-USD", uly: "BTC-USD", optType: "P",
  stk: instId.split("-")[3], expTime: String(expTime), ctVal: "1", ctMult: "0.01", ctValCcy: "BTC",
  lotSz: "1", minSz: "1", tickSz: "0.0001", state: "live",
});

// Each subaccount's uid, as the manifests the rehearsal submits name it; 448800 is the main
// account's. A key of any other account reports a uid of its own.
// By the account a test key names (sim-<kind>-<account>), which for the agent strategies is
// not their subaccount's name: agenthosted keys belong to sub-agent-hosted.
const UIDS = { sma: "448801", agenthosted: "448802", agentremote: "448803" };
const MAIN_UID = "448800";

const accountOf = (key, kind) => {
  if (typeof key !== "string") return null;
  for (const env of ["sim", "live"]) {
    if (key.startsWith(`${env}-${kind}-`)) return key.slice(`${env}-${kind}-`.length);
  }
  return null;
};
const demoKey = (key) => typeof key === "string" && key.startsWith("sim-");

http
  .createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const url = new URL(req.url, "http://x");
    const q = (k) => url.searchParams.get(k);
    const send = (o) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(o));
    };
    const ok = (data) => send({ code: "0", msg: "", data });
    const ts = String(Date.now());
    const id = q("instId");
    const listed = (instId) => OPTIONS.includes(instId);
    const ids = id === null ? OPTIONS : [id];
    if (url.pathname === "/api/v5/market/index-tickers") {
      if (id !== "BTC-USD") return send(UNKNOWN);
      return ok([{ instId: id, idxPx: "100000", ts }]);
    }
    if (url.pathname.startsWith("/api/v5/public/") || url.pathname.startsWith("/api/v5/market/")) {
      if (id !== null && !listed(id)) {
        log("refused an unlisted instrument id", id, "on", url.pathname);
        return send(UNKNOWN);
      }
    }
    if (url.pathname === "/api/v5/public/mark-price") {
      return ok(ids.map((instId) => ({ instId, markPx: MARK, ts })));
    }
    if (url.pathname === "/api/v5/public/instruments") {
      // Coin-margined BTC options: 0.01 BTC a contract.
      return ok(ids.map(option));
    }
    if (url.pathname === "/api/v5/market/ticker" || url.pathname === "/api/v5/market/tickers") {
      return ok(ids.map((instId) => ({ instId, bidPx: BID, askPx: ASK, ts })));
    }
    if (url.pathname === "/api/v5/public/opt-summary") {
      return ok(ids.map((instId) => ({ instId, deltaBS: STRIKES[instId.split("-")[3]], ts })));
    }
    for (const h of ["ok-access-key", "ok-access-sign", "ok-access-timestamp", "ok-access-passphrase"]) {
      if (!req.headers[h]) return send({ code: "50113", msg: `missing ${h}`, data: [] });
    }
    const key = req.headers["ok-access-key"];
    if ((req.headers["x-simulated-trading"] === "1") !== demoKey(key)) {
      return send({ code: "50101", msg: "APIKey does not match current environment.", data: [] });
    }
    if (url.pathname === "/api/v5/account/config") {
      // Test keys: the trade key may trade from a bound IP, the read key may only read.
      const perm = accountOf(key, "trade") ? "read_only,trade" : accountOf(key, "read") ? "read_only" : "";
      log("account/config for", key, "->", perm || "unknown key");
      if (!perm) return send({ code: "50111", msg: "Invalid OK-ACCESS-KEY", data: [] });
      const sub = accountOf(key, "trade") ?? accountOf(key, "read");
      // `label` is the note a human gives a key at OKX and `type` 1 a standard subaccount: a
      // key library add reports both, and its status is refused without a numeric type.
      const label = `rehearsal ${sub} ${accountOf(key, "trade") ? "trade" : "read"}`;
      return ok([
        { perm, ip: "127.0.0.1", uid: UIDS[sub] ?? "448899", mainUid: MAIN_UID, label, type: "1" },
      ]);
    }
    const reader = accountOf(key, "read") ?? accountOf(key, "trade");
    if (url.pathname === "/api/v5/account/balance") {
      const ccy = q("ccy") ?? "BTC";
      return ok([{ mgnRatio: "", details: [{ ccy, eq: EQUITY[reader] ?? "1", mgnRatio: "" }] }]);
    }
    if (url.pathname === "/api/v5/account/positions") {
      const held = positions.get(reader) ?? new Map();
      // As OKX does, each position carries its average open price (`avgPx`); the hosted node
      // reconciles only a position it can price.
      return ok(
        [...held]
          .filter(([, pos]) => pos !== 0)
          .map(([instId, pos]) => ({ instId, pos: String(pos), avgPx: MARK, upl: "0" })),
      );
    }
    if (url.pathname === "/api/v5/trade/orders-pending") {
      const live = [...orders.values()].filter((o) => o.account === reader && o.state === "live");
      return ok(live.map((o) => ({ instId: o.instId, clOrdId: o.clOrdId, side: o.side, sz: o.sz, ordId: o.ordId })));
    }
    if (url.pathname === "/api/v5/trade/order" && req.method === "POST") {
      const o = JSON.parse(body);
      const ordId = String(++seq);
      const account = accountOf(key, "trade");
      if (!account) {
        log("refused order from key", key);
        return send({ code: "1", msg: "", data: [{ sCode: "50120", sMsg: "no trade permission" }] });
      }
      if (!listed(o.instId)) {
        log("refused an order for an unlisted instrument id", o.instId);
        return send({ code: "1", msg: "", data: [{ sCode: UNKNOWN.code, sMsg: UNKNOWN.msg }] });
      }
      orders.set(o.clOrdId, { ...o, ordId, account, state: "live", queries: 0 });
      log("placed", o.clOrdId, o.side, o.sz, "@", o.px, o.instId, "on", account, demoKey(key) ? "demo" : "live");
      return ok([{ ordId, sCode: "0", sMsg: "" }]);
    }
    if (url.pathname === "/api/v5/trade/order" && req.method === "GET") {
      const o = orders.get(q("clOrdId"));
      if (!o) return send({ code: "51603", msg: "Order does not exist", data: [] });
      o.queries += 1;
      if (o.state === "live" && o.queries >= 2) {
        o.state = "filled";
        const held = positions.get(o.account) ?? new Map();
        const signed = (o.side === "sell" ? -1 : 1) * Number(o.sz);
        held.set(o.instId, (held.get(o.instId) ?? 0) + signed);
        positions.set(o.account, held);
        log("filled", o.clOrdId, o.side, o.sz, o.instId, "on", o.account);
      }
      const filled = o.state === "filled";
      return ok([{ ordId: o.ordId, state: o.state, accFillSz: filled ? o.sz : "0", avgPx: filled ? o.px : "" }]);
    }
    if (url.pathname === "/api/v5/trade/cancel-order") {
      const o = orders.get(JSON.parse(body).clOrdId);
      if (o && o.state === "live") o.state = "canceled";
      return ok([{ sCode: "0", sMsg: "" }]);
    }
    send({ code: "404", msg: "unknown path", data: [] });
  })
  .listen(4200, () => {
    log("listening on 4200; strategies trade", OPTIONS.join(", "));
    log("the old app's position on sma:", -1, OPTIONS[0]);
  });
