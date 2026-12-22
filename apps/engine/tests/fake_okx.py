"""A stand-in for OKX that checks what the real one checks: the signature over the exact bytes,
the 30 seconds, expTime. Run by itself it serves the rehearsal in a browser."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
import threading
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qsl, urlsplit

TRADE = ("trade-key", "trade-secret", "trade-pass")
READ = ("read-key", "read-secret", "read-pass")


def expiries() -> list[str]:
    today = datetime.now(UTC)
    return [(today + timedelta(days=d)).strftime("%y%m%d") for d in (3, 10, 30, 90)]


class Okx:
    def __init__(self, port: int = 0) -> None:
        self.spot = Decimal(100000)
        self.vol = 0.50
        #: How the next orders are treated: fill, no_fill, refuse, expired, or an answer lost
        #: after (lost_filled, lost_unfilled) or before (lost_absent) the order took effect.
        self.mode = "fill"
        self.lookups_fail = False
        #: How often an order was looked up.
        self.looked = 0
        #: Calls of the dead-man's switch, and whether it answers them with an error.
        self.beats = 0
        self.beats_fail = False
        self.sent: list[dict[str, Any]] = []
        self.orders: dict[str, dict[str, Any]] = {}
        self.positions: dict[str, Decimal] = {}
        #: The account as OKX describes it: spot mode is 1.
        self.account = {"acctLv": "2", "opAuth": "1", "uid": "100", "mainUid": "100"}
        #: What differs from key to key: what it may do, the IPs it is bound to, its account.
        self.keys = {
            TRADE[0]: {"perm": "read_only,trade", "ip": "10.0.0.1", "label": "phone"},
            READ[0]: {"perm": "read_only", "ip": "", "label": "engine"},
        }
        #: The coin every option settles in; empty: its own.
        self.settles = ""
        #: What OKX answers to any question about the account instead, such as that it is busy.
        self.account_code = "0"
        #: Keys deleted at the venue.
        self.gone: list[str] = []
        self.known = [TRADE, READ]
        self.telegram: list[str] = []
        self.telegram_down = False
        #: Seconds this clock is ahead of the real one.
        self.ahead = 0.0
        self._lock = threading.Lock()
        okx = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None: ...

            def _answer(self, value: Any, status: int = 200) -> None:
                body = json.dumps(value).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                if self.path == "/beat":
                    okx.beats += 1
                    return self._answer({}, 500 if okx.beats_fail else 200)
                with okx._lock:
                    self._answer(okx.get(self.path, dict(self.headers.items())))

            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers.get("content-length", 0))).decode()
                if self.path.startswith("/bot"):
                    okx.telegram.append(json.loads(body)["text"])
                    return self._answer({"ok": True}, 500 if okx.telegram_down else 200)
                if self.path == "/control":
                    for name, value in json.loads(body).items():
                        kind = type(getattr(okx, name))
                        setattr(okx, name, kind(value))
                    return self._answer({"sent": len(okx.sent), "telegram": okx.telegram})
                with okx._lock:
                    answer = okx.post(
                        self.path, body, {k.lower(): v for k, v in self.headers.items()}
                    )
                if answer is None:
                    # The connection drops with nothing said.
                    self.close_connection = True
                    return None
                return self._answer(answer)

        self._server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def add(self, key: tuple[str, str, str], like: dict[str, str]) -> None:
        self.known.append(key)
        self.keys[key[0]] = dict(like)

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def _now(self) -> float:
        return time.time() + self.ahead

    def _who(self, headers: dict[str, str], method: str, path: str, body: str) -> tuple[str, str]:
        """Who signed this, or the venue's code for why not."""
        h = {k.lower(): v for k, v in headers.items()}
        for key, secret, phrase in self.known:
            if h.get("ok-access-key") == key and key not in self.gone:
                stamp = h["ok-access-timestamp"]
                mac = hmac.new(
                    secret.encode(), (stamp + method + path + body).encode(), hashlib.sha256
                )
                if base64.b64encode(mac.digest()).decode() != h["ok-access-sign"]:
                    return "", "50113"
                if h["ok-access-passphrase"] != phrase:
                    return "", "50105"
                if abs(self._now() - datetime.fromisoformat(stamp).timestamp()) > 30:
                    return "", "50102"
                return key, ""
        return "", "50111"

    def get(self, full: str, headers: dict[str, str]) -> Any:
        path, q = urlsplit(full).path, dict(parse_qsl(urlsplit(full).query))
        ok = lambda *rows: {"code": "0", "msg": "", "data": list(rows)}  # noqa: E731
        if path == "/api/v5/market/index-tickers":
            return ok({"instId": q["instId"], "idxPx": str(self.spot)})
        if path == "/api/v5/public/opt-summary":
            base = int(self.spot) // 5000 * 5000
            return ok(
                *(
                    {
                        "instId": f"BTC-USD-{day}-{base + k * 5000}-{right}",
                        "markVol": str(round(self.vol + abs(k) * 0.02 + (3 - i) * 0.03, 4)),
                    }
                    for i, day in enumerate(expiries())
                    for k in range(-3, 4)
                    for right in "CP"
                )
            )
        if path == "/api/v5/market/ticker":
            strike = Decimal(q["instId"].split("-")[3])
            mark = max(Decimal(0), self.spot - strike) / self.spot + Decimal("0.05")
            return ok(
                {
                    "instId": q["instId"],
                    "askPx": f"{mark:.4f}",
                    "bidPx": f"{mark - Decimal('0.002'):.4f}",
                }
            )
        if path == "/api/v5/public/instruments":
            row = {"instId": q["instId"], "state": "live", "lotSz": "1", "minSz": "1"}
            row |= {
                "settleCcy": self.settles or q["instId"].split("-")[0],
                "ctVal": "1",
                "ctMult": "0.01",
            }
            return ok({**row, "tickSz": "0.0001"})
        who, code = self._who(headers, "GET", full, "")
        if not who:
            return {"code": code, "msg": "auth", "data": []}
        if path == "/api/v5/account/config" and self.account_code != "0":
            return {"code": self.account_code, "msg": "", "data": []}
        if path == "/api/v5/account/config":
            return ok(self.account | self.keys[who])
        if path == "/api/v5/account/positions":
            size = self.positions.get(q["instId"], Decimal(0))
            return ok(
                *([{"instId": q["instId"], "pos": str(size), "posSide": "net"}] if size else [])
            )
        if path == "/api/v5/trade/order":
            self.looked += 1
            if self.lookups_fail:
                return {"code": "50001", "msg": "Service temporarily unavailable", "data": []}
            order = self.orders.get(q["clOrdId"])
            return (
                ok(order) if order else {"code": "51603", "msg": "Order does not exist", "data": []}
            )
        return {"code": "50000", "msg": path, "data": []}

    def post(self, path: str, body: str, headers: dict[str, str]) -> Any:
        self.sent.append({"path": path, "body": body, "headers": headers, "at": time.time()})
        who, code = self._who(headers, "POST", path, body)
        no = lambda code, msg: {"code": code, "msg": msg, "data": []}  # noqa: E731
        if who != TRADE[0]:
            return no(code or "50120", "this key cannot trade")
        if self.mode == "expired" or self._now() * 1000 > int(headers.get("exptime", "9" * 15)):
            return no("50102", "Timestamp request expired")
        if self.mode == "lost_absent":
            return None
        o = json.loads(body)
        if o["tdMode"] != ("cash" if self.account["acctLv"] == "1" else "cross"):
            return {"code": "1", "msg": "", "data": [{"sCode": "51000", "sMsg": "tdMode error"}]}
        if self.mode == "refuse":
            row = {"sCode": "51008", "sMsg": "Insufficient balance"}
            return {"code": "1", "msg": "", "data": [row]}
        filled = self.mode not in ("no_fill", "lost_unfilled")
        size = Decimal(o["sz"])
        if filled:
            change = size if o["side"] == "buy" else -size
            self.positions[o["instId"]] = self.positions.get(o["instId"], Decimal(0)) + change
        self.orders[o["clOrdId"]] = {
            "instId": o["instId"],
            "ordId": str(len(self.sent)),
            "state": "filled" if filled else "canceled",
            "accFillSz": o["sz"] if filled else "0",
            "avgPx": o["px"] if filled else "",
        }
        if self.mode in ("lost_filled", "lost_unfilled"):
            return None
        row = {"ordId": str(len(self.sent)), "clOrdId": o["clOrdId"], "sCode": "0", "sMsg": ""}
        return {"code": "0", "msg": "", "data": [row]}


if __name__ == "__main__":
    print(Okx(int(sys.argv[1])).url, flush=True)
    threading.Event().wait()
