"""The console's way to the item store: list items awaiting a human, pass on approvals.

The engine only relays. The console recomputes each item's hash before the human signs it,
and the signing machine verifies both the strategy's signature and the passkey assertion,
so nothing here is trusted to be honest; the token only keeps the list private.
"""

from __future__ import annotations

import functools
import hmac
import json
import logging
import re
import socket
import threading
from collections.abc import Mapping
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Protocol

import jsonschema
import psycopg

from arb.config import CONFIG_DIR
from arb.items.codec import body_hash
from arb.supervisor.envelope import RECIPIENT, envelope_hash, request_id
from arb.supervisor.intake import contract_validator
from arb.supervisor.strategies import LIVE_HOSTS, STRATEGY_ID, Strategy

log = logging.getLogger(__name__)

ITEM_ID = re.compile(r"^[0-9a-f]{64}$")
ASSERTION_FIELDS = ("credentialId", "authenticatorData", "clientDataJson", "signature")
# A WebAuthn assertion is a few hundred bytes; anything far larger is not one.
MAX_BODY = 16 * 1024
MAX_FIELD = 4096
SAFE_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.yaml$")


@dataclass(frozen=True)
class Pending:
    id: str
    body: dict[str, Any]
    submitted_at: str

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, "body": self.body, "submittedAt": self.submitted_at}


class ApprovalTables(Protocol):
    def pending(self) -> list[Pending]: ...
    def insert_approval(self, item: str, assertion: Mapping[str, str]) -> None: ...
    def insert_key_request(
        self,
        request_id: str,
        role: str,
        body: Mapping[str, Any],
        envelope: Mapping[str, Any],
        assertion: Mapping[str, str],
    ) -> None: ...
    def insert_registration(
        self, registration_id: str, body: Mapping[str, Any], assertion: Mapping[str, str]
    ) -> None: ...


class ConfigTables(Protocol):
    def rows(self) -> list[Strategy]: ...
    def save(self, strategy: Strategy) -> None: ...


class PgApprovalTables:
    """Item store through the engine's account, which may read items and append approvals."""

    # Awaiting approval writes no receipt: an item is pending until its first one.
    _PENDING = (
        "SELECT i.id, i.body, i.submitted_at FROM items i "
        "WHERE i.body->'action'->>'kind' <> 'cancel' "
        "AND (i.body->>'expires_at')::timestamptz > now() "
        "AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.body->>'item' = i.id) "
        "ORDER BY i.pos"
    )

    def __init__(self, item_store_dsn: str) -> None:
        self._dsn = item_store_dsn

    def pending(self) -> list[Pending]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(self._PENDING).fetchall()
        return [Pending(r[0], r[1], r[2].isoformat()) for r in rows]

    def insert_approval(self, item: str, assertion: Mapping[str, str]) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO approvals "
                "(item, credential_id, authenticator_data, client_data_json, signature) "
                "VALUES (%s,%s,%s,%s,%s)",
                (item, *(assertion[f] for f in ASSERTION_FIELDS)),
            )

    def insert_key_request(
        self,
        request_id: str,
        role: str,
        body: Mapping[str, Any],
        envelope: Mapping[str, Any],
        assertion: Mapping[str, str],
    ) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO key_requests (id, recipient, role, body, envelope, credential_id, "
                "authenticator_data, client_data_json, signature) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (
                    request_id,
                    RECIPIENT[role],
                    role,
                    json.dumps(body),
                    json.dumps(envelope),
                    *(assertion[f] for f in ASSERTION_FIELDS),
                ),
            )

    def insert_registration(
        self, registration_id: str, body: Mapping[str, Any], assertion: Mapping[str, str]
    ) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO registrations (id, strategy, body, credential_id, "
                "authenticator_data, client_data_json, signature) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                (
                    registration_id,
                    body["strategy"],
                    json.dumps(body),
                    *(assertion[f] for f in ASSERTION_FIELDS),
                ),
            )


class BadRequest(Exception):
    pass


class NotFound(Exception):
    pass


class ApprovalService:
    def __init__(self, tables: ApprovalTables, configs: ConfigTables | None = None) -> None:
        self._tables = tables
        self._configs = configs

    def _strategy_tables(self) -> ConfigTables:
        if self._configs is None:
            raise NotFound("strategies")
        return self._configs

    def list_strategies(self) -> list[dict[str, Any]]:
        return [s.to_json() for s in self._strategy_tables().rows()]

    def save_strategy(self, payload: Any) -> None:
        """Add a strategy or change one; a change stops it until a human approves it again."""
        if not isinstance(payload, dict):
            raise BadRequest("expected an object")
        sid, sub = payload.get("id"), payload.get("subaccount")
        path, config = payload.get("strategy_path"), payload.get("config")
        if not isinstance(sid, str) or not STRATEGY_ID.match(sid):
            raise BadRequest("bad strategy id")
        if not isinstance(sub, str) or not 0 < len(sub) <= 64:
            raise BadRequest("bad subaccount")
        if path not in LIVE_HOSTS:
            raise BadRequest(f"the live node cannot host {path}")
        if not isinstance(config, dict) or config.get("strategy_id") != sid:
            raise BadRequest("config.strategy_id must equal the strategy id")
        if config.get("simulated"):
            raise BadRequest("a live strategy is not simulated")
        for field in ("settings_file", "risk_file"):
            name = config.get(field)
            # Settings and hard risk caps stay reviewed files; the console only picks one.
            if not isinstance(name, str) or not SAFE_FILE.match(name):
                raise BadRequest(f"bad {field}")
            if not (CONFIG_DIR / name).is_file():
                raise BadRequest(f"{field} {name} is not in the release")
        self._strategy_tables().save(
            Strategy(sid, sub, path, LIVE_HOSTS[path], config, None, False, None)
        )

    def register(self, payload: Any) -> None:
        """Pass on a human's decision to put a strategy live or take it off."""
        if not isinstance(payload, dict):
            raise BadRequest("expected an object")
        registration = payload.get("registration")
        assertion = self._assertion(payload.get("assertion"))
        if not _registration_schema().is_valid(registration):
            raise BadRequest("not a registration")
        assert isinstance(registration, dict)
        body = registration["body"]
        if body_hash(body) != registration["id"]:
            raise BadRequest("id does not match the body")
        rows = {s.id: s for s in self._strategy_tables().rows()}
        strategy = rows.get(body["strategy"])
        if strategy is None:
            raise NotFound(body["strategy"])
        if body["item_public_key"] != strategy.item_public_key:
            raise BadRequest("item key does not match the strategy's")
        if body["subaccount"] != strategy.subaccount:
            raise BadRequest("subaccount does not match the strategy's")
        if body["action"] == "enable" and body["config_hash"] != strategy.config_hash():
            raise BadRequest("configuration changed; reload and approve again")
        self._tables.insert_registration(registration["id"], body, assertion)

    def list_pending(self) -> list[dict[str, Any]]:
        return [p.to_json() for p in self._tables.pending()]

    def get_pending(self, item: str) -> dict[str, Any]:
        if not ITEM_ID.match(item):
            raise BadRequest("bad item id")
        for p in self._tables.pending():
            if p.id == item:
                return p.to_json()
        raise NotFound(item)

    def submit_keys(self, payload: Any) -> None:
        """Pass a key request on, one row per recipient; each recipient checks it again."""
        if not isinstance(payload, dict):
            raise BadRequest("expected an object")
        request = payload.get("request")
        assertion = self._assertion(payload.get("assertion"))
        if not _key_request_schema().is_valid(request):
            raise BadRequest("not a key request")
        assert isinstance(request, dict)
        body, envelopes = request["body"], request["envelopes"]
        if request_id(body) != request["id"]:
            raise BadRequest("id does not match the body")
        if set(envelopes) != set(body["envelopes"]):
            raise BadRequest("envelopes do not match the body")
        for role, envelope in envelopes.items():
            if envelope_hash(envelope) != body["envelopes"][role]:
                raise BadRequest(f"{role} envelope does not match its hash")
            if envelope["recipient"] != RECIPIENT[role]:
                raise BadRequest(f"{role} envelope is addressed to the wrong recipient")
        for role, envelope in envelopes.items():
            self._tables.insert_key_request(request["id"], role, body, envelope, assertion)

    @staticmethod
    def _assertion(assertion: Any) -> dict[str, str]:
        if not isinstance(assertion, dict):
            raise BadRequest("missing assertion")
        clean: dict[str, str] = {}
        for f in ASSERTION_FIELDS:
            v = assertion.get(f)
            if not isinstance(v, str) or not v or len(v) > MAX_FIELD:
                raise BadRequest(f"bad assertion field {f}")
            clean[f] = v
        return clean

    def approve(self, payload: Any) -> None:
        if not isinstance(payload, dict):
            raise BadRequest("expected an object")
        item = payload.get("item")
        assertion = payload.get("assertion")
        if not isinstance(item, str) or not ITEM_ID.match(item):
            raise BadRequest("bad item id")
        clean = self._assertion(assertion)
        if all(p.id != item for p in self._tables.pending()):
            raise NotFound(item)
        self._tables.insert_approval(item, clean)


@functools.cache
def _registration_schema() -> jsonschema.Draft202012Validator:
    return contract_validator("registration")


@functools.cache
def _key_request_schema() -> jsonschema.Draft202012Validator:
    return contract_validator("key_request")


def _handler(service: ApprovalService, token: str) -> type[BaseHTTPRequestHandler]:
    expected = f"Bearer {token}".encode()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            log.debug("control api: " + format, *args)

        def _send(self, status: int, payload: Any = None) -> None:
            data = b"" if payload is None else json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self) -> bool:
            given = self.headers.get("authorization", "").encode()
            if hmac.compare_digest(given, expected):
                return True
            self._send(401, {"error": "unauthorized"})
            return False

        def _run(self, call: Any) -> None:
            try:
                result = call()
            except BadRequest as e:
                self._send(400, {"error": str(e)})
            except NotFound as e:
                self._send(404, {"error": f"not found: {e}"})
            except Exception:
                log.exception("control api failed")
                self._send(500, {"error": "internal"})
            else:
                self._send(200 if result is not None else 204, result)

        def do_GET(self) -> None:
            if not self._authorized():
                return
            if self.path == "/v1/strategies":
                self._run(service.list_strategies)
            elif self.path == "/v1/items/pending":
                self._run(service.list_pending)
            elif self.path.startswith("/v1/items/pending/"):
                item = self.path.removeprefix("/v1/items/pending/")
                self._run(lambda: service.get_pending(item))
            else:
                self._send(404, {"error": "no such path"})

        def do_POST(self) -> None:
            if not self._authorized():
                return
            routes = {
                "/v1/approvals": service.approve,
                "/v1/keys": service.submit_keys,
                "/v1/strategies": service.save_strategy,
                "/v1/registrations": service.register,
            }
            handler = routes.get(self.path)
            if handler is None:
                self._send(404, {"error": "no such path"})
                return
            length = int(self.headers.get("content-length") or 0)
            if length <= 0 or length > MAX_BODY:
                self._send(400, {"error": "bad body length"})
                return
            try:
                payload = json.loads(self.rfile.read(length))
            except ValueError:
                self._send(400, {"error": "not json"})
                return
            self._run(lambda: handler(payload))

    return Handler


class _V6Server(ThreadingHTTPServer):
    # Fly's private network is IPv6 only.
    address_family = socket.AF_INET6


def serve(service: ApprovalService, token: str, host: str, port: int) -> ThreadingHTTPServer:
    """Start the control API on a daemon thread and return the server (for shutdown)."""
    if len(token) < 32:
        raise ValueError("the control API token must be at least 32 characters")
    server_class = _V6Server if ":" in host else ThreadingHTTPServer
    server = server_class((host, port), _handler(service, token))
    threading.Thread(target=server.serve_forever, name="control-api", daemon=True).start()
    return server
