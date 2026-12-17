"""Checks for the contract records: manifest, source manifest, code bundle, registration, order
request, resume, and the key library's records.

Each check is the schema plus the rules a schema cannot express. The signer and the console
run the same rules in TypeScript; /contracts/vectors keeps the three in step.
"""

from __future__ import annotations

import functools
import hashlib
import json
import os
import pathlib
from collections.abc import Mapping
from typing import Any

import jsonschema
from referencing import Registry, Resource

from arb.items.codec import body_hash

# In the repository the contracts sit beside apps/; the image copies them to CONTRACTS_DIR.
CONTRACTS = pathlib.Path(
    os.environ.get("CONTRACTS_DIR") or pathlib.Path(__file__).resolve().parents[5] / "contracts"
)
MAX_BUNDLE_BYTES = 1_048_576


@functools.cache
def _registry() -> Registry[Any]:
    schemas = [json.loads(p.read_text()) for p in (CONTRACTS / "schemas").glob("*.json")]
    return Registry().with_resources((s["$id"], Resource.from_contents(s)) for s in schemas)


@functools.cache
def validator(name: str) -> jsonschema.Draft202012Validator:
    """A contract's schema, by file name; `panel#/$defs/reply` names one of its parts."""
    path, _, part = name.partition("#")
    ref = f"https://sunshine.local/contracts/{path}.schema.json" + (f"#{part}" if part else "")
    return jsonschema.Draft202012Validator({"$ref": ref}, registry=_registry())


@functools.cache
def okx_dead_key_codes() -> dict[str, str]:
    """OKX's error codes that say a key cannot be used, each with the reason a holder gives
    (contracts/okx_key_errors.json, quoted from OKX's API documentation). The signer reads the
    same file."""
    data = json.loads((CONTRACTS / "okx_key_errors.json").read_text())
    return {code: c["reason"] for code, c in data["codes"].items()}


def _schema_problems(name: str, record: Any) -> list[str]:
    return [
        f"{'/'.join(str(p) for p in e.absolute_path) or '.'}: {e.message}"
        for e in validator(name).iter_errors(record)
    ]


def manifest_hash(manifest: Mapping[str, Any]) -> str:
    return body_hash(manifest)


def manifest_problems(manifest: Any) -> list[str]:
    """Empty when the manifest is approvable as far as its own text goes."""
    return _schema_problems("manifest", manifest)


def is_hosted(manifest: Mapping[str, Any]) -> bool:
    """A manifest with code runs on the service; one without is a remote strategy's."""
    return "code" in manifest


def source_manifest_problems(manifest: Any) -> list[str]:
    """Empty when a data source's manifest is approvable as far as its own text goes."""
    return _schema_problems("source_manifest", manifest)


def is_source(manifest: Mapping[str, Any]) -> bool:
    """A data source's manifest: its code only reads and reports, and never trades."""
    return manifest.get("type") == "source_manifest"


def bundle_hash(bundle: Mapping[str, Any]) -> str:
    return body_hash(bundle)


def bundle_problems(bundle: Any) -> list[str]:
    problems = _schema_problems("code_bundle", bundle)
    if problems:
        return problems
    size = sum(len(text.encode()) for text in bundle["files"].values())
    if size > MAX_BUNDLE_BYTES:
        problems.append(f"files: {size} bytes, more than {MAX_BUNDLE_BYTES}")
    return problems


def registration_problems(registration: Any) -> list[str]:
    """Empty when the registration is well formed and its id is its body's hash."""
    problems = _schema_problems("registration.v3", registration)
    if problems:
        return problems
    body = registration["body"]
    if body_hash(body) != registration["id"]:
        problems.append("id: not the hash of the body")
    if body["action"] == "enable":
        if body["manifest"]["id"] != body["strategy"]:
            problems.append("strategy: differs from the manifest's id")
        if body["keys"]["trade"] == body["keys"]["read"]:
            problems.append("keys: one key as both")
    return problems


def subaccount_uid_problem(enable: Mapping[str, Any], held: Mapping[str, str]) -> str | None:
    """Why an enable's `subaccount_uid` is not its strategy's to use, or None.

    `held` is what the reader itself holds: the uid of each strategy enabled now. A uid is the
    account the venue holds positions in, so two strategies on one uid would each see the
    other's positions.
    """
    for name, uid in held.items():
        if name != enable["strategy"] and uid == enable["subaccount_uid"]:
            return f"subaccount uid {uid} belongs to {name}"
    return None


def order_request_problems(request: Any) -> list[str]:
    return _schema_problems("order_request", request)


def key_id(api_key: str) -> str:
    """A library key's id; its first 12 digits are the fingerprint both holders show."""
    return hashlib.sha256(api_key.encode()).hexdigest()


def library_key_problems(request: Any) -> list[str]:
    """Empty when the add or remove is well formed as far as the record goes.

    What only the recipient can check comes after: the passkey over the id, expiry, the id
    not used before, and, for an add, `opened_key_problem` once the envelope is open.
    """
    problems = _schema_problems("library_key", request)
    if problems:
        return problems
    body = request["body"]
    if body_hash(body) != request["id"]:
        problems.append("id: not the hash of the body")
    if body["action"] == "add":
        if body_hash(request["envelope"]) != body["envelope"]:
            problems.append("envelope: not the hash the body names")
        if request["envelope"]["recipient"] != body["recipient"]:
            problems.append("envelope: sealed to another recipient than the body names")
    return problems


def opened_key_problem(body: Mapping[str, Any], api_key: str) -> str | None:
    """Why an opened add is not the key the human signed for, or None."""
    if key_id(api_key) != body["key_id"]:
        return "key_id: not the hash of the API key in the envelope"
    return None


def library_status_problems(status: Any) -> list[str]:
    """Empty when a holder's report about a library key is well formed; the schema says it all."""
    return _schema_problems("library_status", status)


def resume_problems(resume: Any) -> list[str]:
    """Empty when the resume request is well formed and its id is its body's hash."""
    problems = _schema_problems("resume", resume)
    if not problems and body_hash(resume["body"]) != resume["id"]:
        problems.append("id: not the hash of the body")
    return problems


def command_request_problems(request: Any) -> list[str]:
    """Empty when the command press is well formed and its id is its body's hash."""
    problems = _schema_problems("command_request", request)
    if not problems and body_hash(request["body"]) != request["id"]:
        problems.append("id: not the hash of the body")
    return problems


def source_enable_problems(request: Any) -> list[str]:
    """Empty when the enable or disable of a data source is well formed and its id is its
    body's hash. Whether it names a read-only key as its manifest asks is for the reader that
    holds the manifest."""
    problems = _schema_problems("source_enable", request)
    if not problems and body_hash(request["body"]) != request["id"]:
        problems.append("id: not the hash of the body")
    return problems


def panel_problems(panel: Any) -> list[str]:
    """Empty when a strategy's panel (its commands and status lines) is well formed: each
    command named once, and the button in force one of its own."""
    problems = _schema_problems("panel", panel)
    if problems:
        return problems
    seen: set[str] = set()
    for c in [*panel["defaults"], *panel["commands"]]:
        if c["command"] in seen:
            problems.append(f"command {c['command']} is declared twice")
        seen.add(c["command"])
        data = {b["callback_data"] for row in c.get("inline_keyboard", []) for b in row}
        if "current" in c and c["current"] not in data:
            problems.append(f"command {c['command']}: current is none of its buttons")
    return problems


def report_problems(report: Any) -> list[str]:
    """Empty when a strategy's report is well formed and within its caps."""
    return _schema_problems("report", report)


def reply_problems(reply: Any) -> list[str]:
    """Empty when a callback's answer to a press is well formed."""
    return _schema_problems("panel#/$defs/reply", reply)
