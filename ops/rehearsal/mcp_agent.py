"""The rehearsal's outside agent: everything it does goes through the console's MCP endpoint.

It waits for the token a human issues on the Agents page, proposes a hosted strategy (the
setup guide's example: a bundle of one file, settings, manifest) and a remote one, and a
second code version that is never approved. Once a human has approved both and entered their
keys, it trades the remote strategy and watches the hosted one trade, then tries what must be
refused. Every check is one line on stdout.

Run from apps/engine:
    uv run python ../../ops/rehearsal/mcp_agent.py <work directory> <console URL>
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from arb.hosted.fake_okx import rehearsal_option
from arb.items.codec import body_hash

WORK, CONSOLE = Path(sys.argv[1]), sys.argv[2]
ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "apps" / "engine" / "config"
STARTED = datetime.now(UTC)
OPTION = rehearsal_option(STARTED)
# The hosted strategy's code: the example in the setup guide, as an agent would copy it.
_GUIDE = (ROOT / "docs" / "v2-setup.md").read_text().split("### Writing a hosted strategy", 1)[1]
EXAMPLE = _GUIDE.split("```python\n", 1)[1].split("```", 1)[0]
ENTRY = "strategy:Seller"
HOSTED, REMOTE = "Agent-Hosted-001", "Agent-Remote-001"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
token = ""
rpc_id = 0


def status_of(value: Any) -> Any:
    return value.get("status") if isinstance(value, dict) else value


def say(line: str) -> None:
    print(line, flush=True)


def wait_file(name: str, secs: float = 600) -> str:
    path = WORK / name
    end = time.time() + secs
    while not path.exists():
        if time.time() > end:
            raise SystemExit(f"timed out waiting for {name}")
        time.sleep(1)
    return path.read_text().strip()


def rpc(method: str, params: dict[str, Any]) -> tuple[int, Any]:
    global rpc_id
    rpc_id += 1
    body = json.dumps({"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params})
    req = urllib.request.Request(f"{CONSOLE}/api/mcp", data=body.encode(), method="POST")
    req.add_header("authorization", f"Bearer {token}")
    req.add_header("content-type", "application/json")
    req.add_header("accept", "application/json, text/event-stream")
    try:
        with opener.open(req, timeout=60) as r:
            raw = r.read().decode()
            status = r.status
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()
    if raw.lstrip().startswith("event:") or raw.lstrip().startswith("data:"):
        raw = "\n".join(line[5:] for line in raw.splitlines() if line.startswith("data:"))
    return status, json.loads(raw) if raw.strip() else None


def call(tool: str, **args: Any) -> tuple[bool, Any]:
    """A tool's answer: (is it an error, the JSON or text it returned)."""
    status, out = rpc("tools/call", {"name": tool, "arguments": args})
    if status != 200 or not isinstance(out, dict) or "result" not in out:
        return True, f"HTTP {status}: {str(out)[:200]}"
    result = out["result"]
    text = "".join(c.get("text", "") for c in result.get("content", []))
    try:
        value: Any = json.loads(text)
    except ValueError:
        value = text
    return bool(result.get("isError")), value


def submit(request: dict[str, Any]) -> tuple[bool, Any]:
    """An order request, sent again after the wait the console's rate limit names."""
    for _ in range(10):
        error, out = call("submit_order_request", request=request)
        wait = re.search(r"rate limit: .* try again in (\d+) s", str(out)) if error else None
        if wait is None:
            return error, out
        time.sleep(int(wait.group(1)) + 1)
    return error, out


# The subaccounts' uids, as the stand-in venue reports them (fake-okx.mjs).
UIDS = {"sub-agent-hosted": "448802", "sub-agent-remote": "448803"}


def manifest(
    strategy: str, mode: str, subaccount: str, code: dict[str, Any] | None, settings: Any
) -> dict[str, Any]:
    m: dict[str, Any] = {
        "version": 1,
        "type": "strategy_manifest",
        "id": strategy,
        "title": f"Rehearsal {mode} strategy",
        "description": "Proposed by the rehearsal's agent over MCP.",
        "mode": mode,
        "subaccount": subaccount,
        "subaccount_uid": UIDS[subaccount],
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
            "max_orders_per_day": 4,
            "max_open_contracts": "1",
            "max_notional": "1",
        },
        "hosts": ["www.okx.com", "ws.okx.com"] if mode == "hosted" else [],
        "previous": None,
    }
    if code is not None:
        m["code"] = code
        m["settings_hash"] = body_hash(settings)
    return m


def order(rid: str, action: dict[str, Any]) -> dict[str, Any]:
    request = {
        "version": 1,
        "type": "order_request",
        "strategy": REMOTE,
        "request_id": rid,
        "action": action,
    }
    return request


def outcome_until(strategy: str, rid: str, wanted: set[str], secs: float = 300) -> Any:
    end = time.time() + secs
    last: Any = None
    while time.time() < end:
        error, last = call("get_order_request", strategy=strategy, request_id=rid)
        if not error and isinstance(last, dict) and last.get("status") in wanted:
            return last
        time.sleep(2)
    return last


def main() -> None:
    global token
    token = wait_file("agent-token.txt")
    rpc(
        "initialize",
        {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "rehearsal-agent", "version": "1"},
        },
    )

    bundle = {"version": 1, "type": "code_bundle", "files": {"strategy.py": EXAMPLE}}
    settings = {"instrument": f"{OPTION}.OKX", "contracts": "1"}
    error, out = call("submit_code_bundle", bundle=bundle)
    say(f"agent submits hosted code over MCP: {'refused ' + str(out) if error else 'stored'}")
    code = {"hash": body_hash(bundle), "entry": ENTRY}
    hosted = manifest(HOSTED, "hosted", "sub-agent-hosted", code, settings)
    error, out = call("submit_manifest", manifest=hosted, settings=settings)
    hosted_hash = out["hash"] if not error else ""
    say(f"agent submits the hosted manifest: {'refused ' + str(out) if error else 'stored'}")
    call("request_enable", strategy=HOSTED, manifest=hosted_hash)
    remote = manifest(REMOTE, "remote", "sub-agent-remote", None, None)
    error, out = call("submit_manifest", manifest=remote)
    remote_hash = out["hash"] if not error else ""
    say(f"agent submits the remote manifest: {'refused ' + str(out) if error else 'stored'}")
    call("request_enable", strategy=REMOTE, manifest=remote_hash)

    (WORK / "agent-proposed.json").write_text(
        json.dumps({"hosted": hosted_hash, "remote": remote_hash})
    )

    # The remote strategy: one open, sent once its host answers.
    open_action = {
        "kind": "open",
        "order": {"instrument": OPTION, "side": "sell", "size": "1", "price": "0.015"},
    }
    # Until a human enables the strategy the console refuses the request; once its host runs it
    # takes the request up. A request refused or not taken up in time is decided for good, so
    # the next attempt is a new request id.
    first: Any = None
    attempt = 0
    end = time.time() + 600
    while time.time() < end:
        attempt += 1
        rid = f"remote-open-{attempt:04d}"
        error, first = submit(order(rid, open_action))
        if not error and status_of(first) == "requested":
            first = outcome_until(REMOTE, rid, {"submitted", "refused", "expired"}, 30)
        if not error and status_of(first) == "submitted":
            break
        time.sleep(3)
    opened = rid
    say(f"remote order request over MCP: {status_of(first)}")
    filled = outcome_until(REMOTE, opened, {"filled", "rejected", "voided"}, 600)
    say(f"remote order after the human's approval: {(filled or {}).get('status')}")
    error, again = submit(order(opened, open_action))
    same = isinstance(again, dict) and again.get("order_id") == first.get("order_id")
    say(f"the same request sent again: same order, not placed twice: {same}")
    changed = {**open_action, "order": {**open_action["order"], "price": "0.0151"}}
    error, reused = submit(order(opened, changed))
    say(
        f"a reused request id for another order: {status_of(reused)}"
        f" ({reused.get('detail') if isinstance(reused, dict) else ''})"
    )
    # A buy-back priced 5.2% over mark: inside the gate's 50%, outside the manifest's 5% band.
    close = {
        "kind": "close",
        "parent": opened,
        "order": {"instrument": OPTION, "side": "buy", "size": "1", "price": "0.0163"},
    }
    # The host reads the venue's positions every few seconds; until it sees the fill, the gate
    # refuses a buy as larger than the short. A refusal is the answer to its request id for
    # good, so each attempt is a new one.
    for n in range(1, 11):
        closing = f"remote-close-over-band-{n:02d}"
        error, over = submit(order(closing, close))
        if status_of(over) == "requested":
            over = outcome_until(REMOTE, closing, {"submitted", "refused", "expired"}, 30)
        if status_of(over) not in ("refused", "expired"):
            break
        time.sleep(2)
    say(f"a close over the manifest's price band, at the gate: {status_of(over)}")
    judged = outcome_until(REMOTE, closing, {"rejected", "filled"}, 120)
    judged = judged if isinstance(judged, dict) else {}
    say(
        f"the same close at the signer: {(judged or {}).get('status')}"
        f" ({((judged or {}).get('events') or [{}])[-1].get('detail', '')})"
    )

    # The framework's id for the same option, with its venue suffix: OKX lists no such id, and
    # the stand-in venue refuses it as OKX would, so the order never stands.
    suffixed = {
        "kind": "open",
        "order": {"instrument": f"{OPTION}.OKX", "side": "sell", "size": "1", "price": "0.015"},
    }
    error, wrong = submit(order("remote-open-suffixed", suffixed))
    if not error and status_of(wrong) == "submitted":
        wrong = outcome_until(REMOTE, "remote-open-suffixed", {"rejected", "voided", "filled"}, 120)
    elif error:
        wrong = f"refused: {wrong}"
    last = (wrong.get("events") or [{}])[-1] if isinstance(wrong, dict) else {}
    why = last.get("detail", "") if isinstance(wrong, dict) else str(wrong)[:120]
    say(f"an open for a venue-suffixed id: {status_of(wrong)} ({why})")

    # The hosted strategy places its own order; the agent only watches.
    end = time.time() + 600
    hosted_status = None
    while time.time() < end:
        error, listed = call("list_order_requests", strategy=HOSTED)
        rows = listed.get("orders", listed) if isinstance(listed, dict) else listed
        if not error and isinstance(rows, list) and rows:
            hosted_status = rows[0].get("status")
            if hosted_status in ("filled", "rejected", "voided"):
                break
        time.sleep(3)
    say(f"hosted strategy's own open, read over MCP: {hosted_status}")

    # A second code version of the hosted strategy, proposed but never approved.
    other = {
        "version": 1,
        "type": "code_bundle",
        "files": {"strategy.py": EXAMPLE + "\n# UNAPPROVED VERSION\n"},
    }
    call("submit_code_bundle", bundle=other)
    unapproved = manifest(
        HOSTED,
        "hosted",
        "sub-agent-hosted",
        {"hash": body_hash(other), "entry": ENTRY},
        settings,
    )
    unapproved["previous"] = hosted_hash
    error, out = call("submit_manifest", manifest=unapproved)
    say(f"agent submits an unapproved code version: {'refused ' + str(out) if error else 'stored'}")
    (WORK / "agent-unapproved-code.txt").write_text(body_hash(other))
    (WORK / "agent-orders-done").write_text("done")
    wait_file("token-revoked")
    error, out = call("list_strategies")
    say(f"the revoked token: {'refused' if error else 'accepted'} ({str(out)[:80]})")


if __name__ == "__main__":
    try:
        main()
    finally:
        (WORK / "agent-finished").write_text("yes")
