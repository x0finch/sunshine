"""Checks for the contract records: manifest, code bundle, registration, order request, resume,
and the key library's records.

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
from decimal import Decimal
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
def validator(name: str) -> jsonschema.Draft202012Validator:
    schemas = {
        s["$id"]: s
        for s in (json.loads(p.read_text()) for p in (CONTRACTS / "schemas").glob("*.json"))
    }
    registry: Registry[Any] = Registry().with_resources(
        (i, Resource.from_contents(s)) for i, s in schemas.items()
    )
    root = schemas[f"https://sunshine.local/contracts/{name}.schema.json"]
    return jsonschema.Draft202012Validator(root, registry=registry)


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
    problems = _schema_problems("manifest", manifest)
    if problems:
        return problems
    slots = [k["slot"] for k in manifest["keys"]]
    if len(set(slots)) != len(slots):
        problems.append("keys: slot names repeat")
    return problems


def trade_slots(manifest: Mapping[str, Any]) -> list[str]:
    return [k["slot"] for k in manifest["keys"] if k["permission"] == "trade"]


def read_slots(manifest: Mapping[str, Any]) -> list[str]:
    return [k["slot"] for k in manifest["keys"] if k["permission"] == "read"]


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


def registration_v2_problems(registration: Any) -> list[str]:
    """Empty when the registration is well formed and its id is its body's hash."""
    problems = _schema_problems("registration.v2", registration)
    if problems:
        return problems
    body = registration["body"]
    if body_hash(body) != registration["id"]:
        problems.append("id: not the hash of the body")
    if body["action"] == "enable":
        problems += [f"manifest/{p}" for p in manifest_problems(body["manifest"])]
        if body["manifest"]["id"] != body["strategy"]:
            problems.append("strategy: differs from the manifest's id")
    return problems


def subaccount_uid_problem(
    manifest: Mapping[str, Any], held: Mapping[str, Mapping[str, Any]]
) -> str | None:
    """Why an enable's `subaccount_uid` is not its strategy's to use, or None.

    `held` is what the reader itself holds: the manifest last approved for each strategy, live
    or taken off. A uid is the account every key check compares with, so two strategies on one
    uid would share keys and positions whatever their subaccount names; a new version keeps
    the uid its strategy was approved on.
    """
    uid, strategy = manifest["subaccount_uid"], manifest["id"]
    own = held.get(strategy)
    if own is not None and own["subaccount_uid"] != uid:
        return (
            f"{strategy} trades in subaccount uid {own['subaccount_uid']}; "
            "a new subaccount is a new strategy"
        )
    for name, other in held.items():
        if name != strategy and other["subaccount_uid"] == uid:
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


def key_binding_problems(binding: Any) -> list[str]:
    """Empty when the binding is well formed as far as the record goes.

    One key fills one slot, so a key is never in use under two names.
    """
    problems = _schema_problems("key_binding", binding)
    if problems:
        return problems
    body = binding["body"]
    if body_hash(body) != binding["id"]:
        problems.append("id: not the hash of the body")
    keys = list(body["keys"].values())
    if len(set(keys)) != len(keys):
        problems.append("keys: one key in two slots")
    return problems


def binding_manifest_problem(body: Mapping[str, Any], manifest: Mapping[str, Any]) -> str | None:
    """Why a binding is not for `manifest`, the one the reader holds as approved, or None."""
    if body["manifest"] != manifest_hash(manifest):
        return "manifest: not the approved manifest"
    for field, own in (
        ("strategy", manifest["id"]),
        ("subaccount", manifest["subaccount"]),
        ("subaccount_uid", manifest["subaccount_uid"]),
    ):
        if body[field] != own:
            return f"{field}: not the manifest's"
    slots = {k["slot"] for k in manifest["keys"]}
    for slot in sorted(body["keys"]):
        if slot not in slots:
            return f"keys: {slot} is not a slot of the manifest"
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


def close_request_problems(request: Any) -> list[str]:
    """Empty when the close request is well formed and its id is its body's hash.

    Beyond the schema: each instrument once, and no position of zero contracts.
    """
    problems = _schema_problems("close_request", request)
    if problems:
        return problems
    if body_hash(request["body"]) != request["id"]:
        return ["id: not the hash of the body"]
    instruments = [p["instrument"] for p in request["body"]["positions"]]
    if len(set(instruments)) != len(instruments):
        return ["positions: an instrument repeats"]
    if any(Decimal(p["contracts"]) == 0 for p in request["body"]["positions"]):
        return ["positions: zero contracts"]
    return []


def limit_change_problems(change: Any) -> list[str]:
    """Empty when the limit change is well formed and its id is its body's hash."""
    problems = _schema_problems("limit_change", change)
    if not problems and body_hash(change["body"]) != change["id"]:
        problems.append("id: not the hash of the body")
    return problems


def pause_request_problems(request: Any) -> list[str]:
    """Empty when the pause request is well formed and its id is its body's hash."""
    problems = _schema_problems("pause_request", request)
    if not problems and body_hash(request["body"]) != request["id"]:
        problems.append("id: not the hash of the body")
    return problems
