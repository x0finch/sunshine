// A fake OKX V5 for the local rehearsal: accepts signed orders, fills each on its second query.
import http from "node:http";

const orders = new Map(); // clOrdId -> order
let seq = 0;
const log = (...a) => console.log(new Date().toISOString(), "fake-okx", ...a);

http
  .createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const url = new URL(req.url, "http://x");
    const send = (o) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(o));
    };
    if (url.pathname === "/api/v5/public/mark-price") {
      return send({ code: "0", msg: "", data: [{ markPx: "0.0155" }] });
    }
    if (url.pathname === "/api/v5/public/instruments") {
      // A coin-margined BTC option: 0.01 BTC a contract.
      return send({ code: "0", msg: "", data: [{ instId: url.searchParams.get("instId"), ctVal: "1", ctMult: "0.01", ctValCcy: "BTC" }] });
    }
    for (const h of ["ok-access-key", "ok-access-sign", "ok-access-timestamp", "ok-access-passphrase"]) {
      if (!req.headers[h]) return send({ code: "50113", msg: `missing ${h}`, data: [] });
    }
    if (req.headers["x-simulated-trading"] !== "1") {
      return send({ code: "50101", msg: "not a demo request", data: [] });
    }
    if (url.pathname === "/api/v5/account/config") {
      // Test keys: the trade key may trade from a bound IP, the read key may only read.
      const key = req.headers["ok-access-key"];
      const perm = key === "sim-trade-key" ? "read_only,trade" : key === "sim-read-key" ? "read_only" : "";
      log("account/config for", key, "->", perm || "unknown key");
      if (!perm) return send({ code: "50111", msg: "Invalid OK-ACCESS-KEY", data: [] });
      return send({ code: "0", msg: "", data: [{ perm, ip: "127.0.0.1" }] });
    }
    if (url.pathname === "/api/v5/trade/order" && req.method === "POST") {
      const o = JSON.parse(body);
      const ordId = String(++seq);
      if (req.headers["ok-access-key"] !== "sim-trade-key") {
        log("refused order from key", req.headers["ok-access-key"]);
        return send({ code: "1", msg: "", data: [{ sCode: "50120", sMsg: "no trade permission" }] });
      }
      orders.set(o.clOrdId, { ...o, ordId, state: "live", queries: 0 });
      log("placed", o.clOrdId, o.side, o.sz, "@", o.px, o.instId);
      return send({ code: "0", msg: "", data: [{ ordId, sCode: "0", sMsg: "" }] });
    }
    if (url.pathname === "/api/v5/trade/order" && req.method === "GET") {
      const o = orders.get(url.searchParams.get("clOrdId"));
      if (!o) return send({ code: "51603", msg: "Order does not exist", data: [] });
      o.queries += 1;
      if (o.state === "live" && o.queries >= 2) {
        o.state = "filled";
        log("filled", o.clOrdId);
      }
      const filled = o.state === "filled";
      return send({
        code: "0",
        msg: "",
        data: [{ ordId: o.ordId, state: o.state, accFillSz: filled ? o.sz : "0", avgPx: filled ? o.px : "" }],
      });
    }
    if (url.pathname === "/api/v5/trade/cancel-order") {
      const o = orders.get(JSON.parse(body).clOrdId);
      if (o && o.state === "live") o.state = "canceled";
      return send({ code: "0", msg: "", data: [{ sCode: "0", sMsg: "" }] });
    }
    send({ code: "404", msg: "unknown path", data: [] });
  })
  .listen(4200, () => log("listening on 4200"));
