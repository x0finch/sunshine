"""An agent's part in the rehearsal: propose strategies through the control API, as the
console will on its behalf over MCP. Prints one line per check for checks.txt.

Run from apps/engine with the control API on localhost:8081:
    uv run python ../../ops/rehearsal/agent.py <control token> <owner URL of the main database>
"""

from __future__ import annotations

import hashlib
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import psycopg

from arb.items.codec import body_hash

BASE = "http://127.0.0.1:8081"
TOKEN, OWNER = sys.argv[1], sys.argv[2]
CONFIG = Path(__file__).resolve().parents[2] / "apps" / "engine" / "config"


def call(path: str, body: Any = None, agent: str | None = "agent-sim") -> tuple[int, Any]:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method="POST" if data else "GET")
    req.add_header("authorization", f"Bearer {TOKEN}")
    if agent is not None:
        req.add_header("x-agent-id", agent)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=10) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"null")


bundle = {"version": 1, "type": "code_bundle", "files": {"strategy.py": "class S:\n    pass\n"}}
settings = {"note": "rehearsal"}
manifest = {
    "version": 1,
    "type": "strategy_manifest",
    "id": "Agent-Sim-001",
    "title": "Rehearsal hosted strategy",
    "description": "Proposed by the rehearsal's agent; never approved here.",
    "mode": "hosted",
    "subaccount": "sub-agent-sim",
    "code": {"hash": body_hash(bundle), "entry": "strategy:S"},
    "settings_hash": body_hash(settings),
    "risk": {
        "name": "risk.yaml",
        "hash": hashlib.sha256((CONFIG / "risk.yaml").read_bytes()).hexdigest(),
    },
    "keys": [
        {"slot": "main-trade", "venue": "okx", "permission": "trade"},
        {"slot": "main-read", "venue": "okx", "permission": "read"},
    ],
    "limits": {
        "instruments": ["BTC-USD-"],
        "max_size": "1",
        "price_band": "0.05",
        "max_orders_per_day": 2,
        "max_open_contracts": "1",
        "max_notional": "0.01",
    },
    "hosts": [],
    "previous": None,
}

print(f"agent submits code: {call('/v1/agent/code-bundles', {'bundle': bundle})}")
status, out = call("/v1/agent/manifests", {"manifest": manifest, "settings": settings})
print(f"agent submits a hosted manifest: {status} {out}")
h = out["hash"] if status == 200 else "0" * 64
status, _ = call("/v1/agent/enable-requests", {"strategy": manifest["id"], "manifest": h})
print(f"agent asks a human to enable it: {status}")
print(f"another agent reads it: {call(f'/v1/agent/manifests/{h}', agent='agent-other')[0]}")
fake = {
    "registration": {"id": "0" * 64, "body": {}},
    "assertion": {
        f: "x" for f in ("credentialId", "authenticatorData", "clientDataJson", "signature")
    },
}
print(f"agent relays a registration: {call('/v1/registrations', fake)[0]}")
status, detail = call(f"/v1/agent/strategies/{manifest['id']}")
print(
    "agent strategy after its request (enabled | approved | versions): "
    f"{detail.get('enabled')} | {detail.get('approvedManifest')} | "
    f"{len(detail.get('versions', []))}"
)
host = OWNER.split("@", 1)[1]


def as_role(url: str, sql: str) -> str:
    try:
        with psycopg.connect(url) as conn:
            conn.execute(sql)
        return "allowed"
    except psycopg.Error as e:
        return str(e).splitlines()[0]


control = f"postgresql://arb_control:control-sim@{host}"
supervisor = f"postgresql://arb_supervisor:arbsup-sim@{host}"
print(
    "control role changing a stored manifest: "
    + as_role(control, "UPDATE manifests SET submitted_by = 'x'")
)
print(
    "control role marking a strategy live: "
    + as_role(control, "UPDATE strategies SET enabled = true")
)
print(
    "supervisor role adding a manifest: "
    + as_role(
        supervisor,
        "INSERT INTO manifests (hash, strategy, body, submitted_by) "
        f"VALUES ('{'1' * 64}', 'Agent-Sim-001', '{{}}', 'x')",
    )
)
print(
    "control role reading a sealed key: " + as_role(control, "SELECT sealed FROM strategy_secrets")
)
print("owner rewriting a code bundle: " + as_role(OWNER, "DELETE FROM code_bundles"))
