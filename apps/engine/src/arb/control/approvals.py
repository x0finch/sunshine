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
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Protocol

import jsonschema
import psycopg

from arb.config import CONFIG_DIR
from arb.control.drafts import BadRequest, DraftService, Forbidden, NotFound, agent_id
from arb.control.orders import OrderRequests, Unavailable
from arb.items.codec import body_hash
from arb.items.contracts import manifest_hash, registration_v2_problems
from arb.supervisor.agents import previous_problem
from arb.supervisor.envelope import RECIPIENT, envelope_hash, request_id
from arb.supervisor.intake import contract_validator
from arb.supervisor.strategies import LIVE_HOSTS, STRATEGY_ID, Strategy

__all__ = ["ApprovalService", "BadRequest", "Forbidden", "NotFound", "Pending", "serve"]

log = logging.getLogger(__name__)

ITEM_ID = re.compile(r"^[0-9a-f]{64}$")
ASSERTION_FIELDS = ("credentialId", "authenticatorData", "clientDataJson", "signature")
# A WebAuthn assertion is a few hundred bytes; anything far larger is not one. A version 2
# registration carries its manifest; a code bundle is up to 1 MiB of text, escaped in JSON.
MAX_BODY = 16 * 1024
MAX_BODY_FOR = {
    "/v1/registrations": 64 * 1024,
    "/v1/agent/manifests": 256 * 1024,
    "/v1/agent/code-bundles": 8 * 1024 * 1024,
}
CONTENT_PATHS = {"code-bundles": "code_bundle", "settings": "settings"}
# The console passes an agent's identity on in this header, after authenticating the agent.
AGENT_HEADER = "x-agent-id"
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
        recipient: str,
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
        recipient: str,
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
                    recipient,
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


class ApprovalService:
    def __init__(
        self,
        tables: ApprovalTables,
        configs: ConfigTables | None = None,
        drafts: DraftService | None = None,
        orders: OrderRequests | None = None,
    ) -> None:
        self._tables = tables
        self._configs = configs
        self.drafts = drafts
        self.orders = orders

    def _drafts(self) -> DraftService:
        if self.drafts is None:
            raise NotFound("agent strategies")
        return self.drafts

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
        if _version(registration) == 2:
            assert isinstance(registration, dict)
            self._register_v2(registration, assertion)
            return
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
        if strategy.kind != "rule":
            raise BadRequest(f"{strategy.id} is registered by its manifest (version 2)")
        if body["item_public_key"] != strategy.item_public_key:
            raise BadRequest("item key does not match the strategy's")
        if body["subaccount"] != strategy.subaccount:
            raise BadRequest("subaccount does not match the strategy's")
        if body["action"] == "enable" and body["config_hash"] != strategy.config_hash():
            raise BadRequest("configuration changed; reload and approve again")
        self._tables.insert_registration(registration["id"], body, assertion)

    def _register_v2(self, registration: dict[str, Any], assertion: dict[str, str]) -> None:
        """Pass on a decision over a manifest. The supervisor and the signer check it again."""
        problems = registration_v2_problems(registration)
        if problems:
            raise BadRequest(f"not a registration: {problems[0]}")
        body = registration["body"]
        drafts = self._drafts()
        strategy = drafts.strategy(body["strategy"])
        if strategy is None or strategy.kind != "agent":
            raise NotFound(body["strategy"])
        if body["action"] == "enable":
            if body["item_public_key"] != strategy.item_public_key:
                raise BadRequest("item key does not match the strategy's")
            h = manifest_hash(body["manifest"])
            stored = drafts.stored_manifest(h)
            if stored is None or stored.strategy != strategy.id or stored.body != body["manifest"]:
                raise BadRequest("manifest is not the one stored")
            reason = previous_problem(body["manifest"], strategy.approved_hash)
            if reason is not None:
                raise BadRequest(f"previous: {reason}")
        elif body["manifest_hash"] != strategy.approved_hash:
            raise BadRequest("names a manifest that is not the live one")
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
        if _version(request) == 2:
            assert isinstance(request, dict)
            self._submit_keys_v2(request, assertion)
            return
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
            self._tables.insert_key_request(
                request["id"], role, RECIPIENT[role], body, envelope, assertion
            )

    def _submit_keys_v2(self, request: dict[str, Any], assertion: dict[str, str]) -> None:
        """One row per slot, addressed to the recipient the slot's permission names."""
        if not _key_request_v2_schema().is_valid(request):
            raise BadRequest("not a key request")
        body, envelopes = request["body"], request["envelopes"]
        if request_id(body) != request["id"]:
            raise BadRequest("id does not match the body")
        if set(envelopes) != set(body["envelopes"]):
            raise BadRequest("envelopes do not match the body")
        drafts = self._drafts()
        strategy = drafts.strategy(body["strategy"])
        if strategy is None or strategy.kind != "agent":
            raise NotFound(body["strategy"])
        manifest = drafts.approved_manifest(strategy)
        if manifest is None or manifest_hash(manifest) != body["manifest"]:
            raise BadRequest("keys are entered only for the manifest approved")
        if body["subaccount"] != manifest["subaccount"]:
            raise BadRequest("subaccount is not the manifest's")
        permission = {k["slot"]: k["permission"] for k in manifest["keys"]}
        for slot, envelope in envelopes.items():
            if slot not in permission:
                raise BadRequest(f"slot {slot} is not in the manifest")
            if envelope_hash(envelope) != body["envelopes"][slot]:
                raise BadRequest(f"{slot} envelope does not match its hash")
            if envelope["recipient"] != RECIPIENT[permission[slot]]:
                raise BadRequest(f"{slot} envelope is addressed to the wrong recipient")
        for slot, envelope in envelopes.items():
            self._tables.insert_key_request(
                request["id"], slot, envelope["recipient"], body, envelope, assertion
            )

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


def _version(record: Any) -> Any:
    body = record.get("body") if isinstance(record, dict) else None
    return body.get("version") if isinstance(body, dict) else None


@functools.cache
def _registration_schema() -> jsonschema.Draft202012Validator:
    return contract_validator("registration")


@functools.cache
def _key_request_schema() -> jsonschema.Draft202012Validator:
    return contract_validator("key_request")


@functools.cache
def _key_request_v2_schema() -> jsonschema.Draft202012Validator:
    return contract_validator("key_request.v2")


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
            except Forbidden as e:
                self._send(403, {"error": str(e)})
            except NotFound as e:
                self._send(404, {"error": f"not found: {e}"})
            except Unavailable as e:
                self._send(503, {"error": str(e)})
            except Exception:
                log.exception("control api failed")
                self._send(500, {"error": "internal"})
            else:
                self._send(200 if result is not None else 204, result)

        def _agent(self) -> str | None:
            """The agent the console says it acts for; None when a human uses the console."""
            return self.headers.get(AGENT_HEADER)

        def _get_agent(self, agent: str) -> None:
            d = service.drafts
            assert d is not None
            parts = self.path.removeprefix("/v1/agent/").split("/")
            if parts == ["strategies"]:
                self._run(lambda: d.agent_strategies(agent))
            elif len(parts) == 2 and parts[0] == "strategies":
                self._run(lambda: d.agent_strategy(agent, parts[1]))
            elif len(parts) == 2 and parts[0] == "manifests":
                self._run(lambda: d.agent_manifest(agent, parts[1]))
            elif len(parts) == 2 and parts[0] in CONTENT_PATHS:
                self._run(lambda: d.agent_content(agent, CONTENT_PATHS[parts[0]], parts[1]))
            elif parts[0] == "order-requests" and service.orders is not None:
                o = service.orders
                if len(parts) == 2:
                    self._run(lambda: o.agent_recent(agent, parts[1]))
                elif len(parts) == 3:
                    self._run(lambda: o.agent_outcome(agent, parts[1], parts[2]))
                else:
                    self._send(404, {"error": "no such path"})
            else:
                self._send(404, {"error": "no such path"})

        def _get_human(self) -> bool:
            parts = self.path.removeprefix("/v1/").split("/")
            if len(parts) != 2 and parts != ["enable-requests"]:
                return False
            if service.drafts is None:
                return False
            d = service.drafts
            if parts[0] == "order-requests":
                if service.orders is None:
                    return False
                o = service.orders
                self._run(lambda: o.human_recent(parts[1]))
            elif parts == ["enable-requests"]:
                self._run(d.human_enable_requests)
            elif parts[0] == "strategies":
                self._run(lambda: d.human_strategy(parts[1]))
            elif parts[0] == "manifests":
                self._run(lambda: d.human_manifest(parts[1]))
            elif parts[0] == "risk-files":
                self._run(lambda: d.human_risk_file(parts[1]))
            elif parts[0] in CONTENT_PATHS:
                self._run(lambda: d.human_content(CONTENT_PATHS[parts[0]], parts[1]))
            else:
                return False
            return True

        def _caller(self) -> tuple[bool, str | None]:
            """Whether to go on, and the agent for an agent path. Each path has one kind of
            caller: an agent never reaches a human's path, nor a human an agent's."""
            agent_path = self.path.startswith("/v1/agent/")
            given = self._agent()
            if agent_path and given is None:
                self._send(400, {"error": "an agent path needs the agent's identity"})
                return False, None
            if not agent_path and given is not None:
                self._send(403, {"error": "agents cannot use this path"})
                return False, None
            if not agent_path:
                return True, None
            try:
                return True, agent_id(given)
            except BadRequest as e:
                self._send(400, {"error": str(e)})
                return False, None

        def do_GET(self) -> None:
            if not self._authorized():
                return
            go, agent = self._caller()
            if not go:
                return
            if agent is not None:
                if service.drafts is None:
                    self._send(404, {"error": "no such path"})
                else:
                    self._get_agent(agent)
                return
            if self.path == "/v1/strategies":
                self._run(service.list_strategies)
            elif self.path == "/v1/items/pending":
                self._run(service.list_pending)
            elif self.path.startswith("/v1/items/pending/"):
                item = self.path.removeprefix("/v1/items/pending/")
                self._run(lambda: service.get_pending(item))
            elif not self._get_human():
                self._send(404, {"error": "no such path"})

        def do_POST(self) -> None:
            if not self._authorized():
                return
            go, agent = self._caller()
            if not go:
                return
            routes: dict[str, Callable[[Any], Any]] = {
                "/v1/approvals": service.approve,
                "/v1/keys": service.submit_keys,
                "/v1/strategies": service.save_strategy,
                "/v1/registrations": service.register,
            }
            if agent is not None and service.drafts is not None:
                d, a = service.drafts, agent
                routes = {
                    "/v1/agent/code-bundles": lambda p: d.submit_bundle(a, p),
                    "/v1/agent/manifests": lambda p: d.submit_manifest(a, p),
                    "/v1/agent/enable-requests": lambda p: d.request_enable(a, p),
                }
                if service.orders is not None:
                    o = service.orders
                    routes["/v1/agent/order-requests"] = lambda p: o.submit(a, p)
            handler = routes.get(self.path)
            if handler is None:
                self._send(404, {"error": "no such path"})
                return
            length = int(self.headers.get("content-length") or 0)
            if length <= 0 or length > MAX_BODY_FOR.get(self.path, MAX_BODY):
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
