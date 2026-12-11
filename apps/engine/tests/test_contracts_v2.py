"""The version 2 contract vectors: every valid case is accepted and its hash reproduced, every
invalid case refused, by the same checks the engine runs on what it receives."""

from __future__ import annotations

import base64
import json
import pathlib
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import load_der_private_key

from arb.items.codec import body_hash, client_order_id, seal
from arb.items.contracts import (
    binding_manifest_problem,
    bundle_problems,
    close_request_problems,
    key_binding_problems,
    key_id,
    library_key_problems,
    library_status_problems,
    limit_change_problems,
    manifest_problems,
    opened_key_problem,
    order_request_problems,
    pause_request_problems,
    registration_v2_problems,
    resume_problems,
    subaccount_uid_problem,
    validator,
)
from arb.supervisor.envelope import intake_key, open_envelope

VECTORS = pathlib.Path(__file__).resolve().parents[3] / "contracts" / "vectors"


def load(name: str) -> dict[str, Any]:
    return json.loads((VECTORS / name).read_text())


MANIFESTS, BUNDLES = load("manifest.json"), load("code_bundle.json")
REGISTRATIONS, ITEMS = load("registration.v2.json"), load("item.v2.json")
ORDERS, INTAKE = load("order_request.json"), load("key_intake.v2.json")
KEY = Ed25519PrivateKey.from_private_bytes(
    bytes.fromhex(load("vectors.json")["test_private_key_seed"])
)


def named(cases: list[dict[str, Any]]) -> Any:
    return pytest.mark.parametrize("case", cases, ids=lambda c: c["name"])


@named(MANIFESTS["valid"])
def test_a_valid_manifest_is_accepted_and_its_hash_reproduced(case: dict[str, Any]) -> None:
    assert manifest_problems(case["manifest"]) == []
    assert body_hash(case["manifest"]) == case["hash"]


@named(MANIFESTS["invalid"])
def test_an_invalid_manifest_is_refused(case: dict[str, Any]) -> None:
    assert manifest_problems(case["record"]) != []
    schema_only = validator("manifest").is_valid(case["record"])
    assert schema_only == (case["by"] == "code")


def test_a_replacing_manifest_names_the_one_before() -> None:
    first, second = MANIFESTS["valid"][1], MANIFESTS["valid"][2]
    assert second["manifest"]["previous"] == first["hash"]


def test_the_hosted_manifest_names_the_vector_bundle_and_settings() -> None:
    hosted = MANIFESTS["valid"][0]["manifest"]
    assert hosted["code"]["hash"] == BUNDLES["valid"][0]["hash"]
    assert hosted["settings_hash"] == body_hash(MANIFESTS["settings"]) == MANIFESTS["settings_hash"]


def built(case: dict[str, Any]) -> Any:
    if "generate" not in case:
        return case["record"]
    g = case["generate"]
    files = {f"f{i}.py": g["char"] * g["size"] for i in range(g["count"])}
    return {"version": 1, "type": "code_bundle", "files": files}


@named(BUNDLES["valid"])
def test_a_valid_bundle_is_accepted_and_its_hash_reproduced(case: dict[str, Any]) -> None:
    assert bundle_problems(case["bundle"]) == []
    assert body_hash(case["bundle"]) == case["hash"]


@named(BUNDLES["invalid"])
def test_an_invalid_bundle_is_refused(case: dict[str, Any]) -> None:
    bundle = built(case)
    assert bundle_problems(bundle) != []
    assert validator("code_bundle").is_valid(bundle) == (case["by"] == "code")


CLOSE_REQUESTS = load("close_request.json")


@named(CLOSE_REQUESTS["valid"])
def test_a_valid_close_request_is_accepted(case: dict[str, Any]) -> None:
    assert close_request_problems(case["close_request"]) == []


@named(CLOSE_REQUESTS["invalid"])
def test_an_invalid_close_request_is_refused(case: dict[str, Any]) -> None:
    assert close_request_problems(case["record"]) != []
    assert validator("close_request").is_valid(case["record"]) == (case["by"] == "code")


PAUSE_REQUESTS = load("pause_request.json")


@named(PAUSE_REQUESTS["valid"])
def test_a_valid_pause_request_is_accepted(case: dict[str, Any]) -> None:
    assert pause_request_problems(case["pause_request"]) == []


@named(PAUSE_REQUESTS["invalid"])
def test_an_invalid_pause_request_is_refused(case: dict[str, Any]) -> None:
    assert pause_request_problems(case["record"]) != []
    assert validator("pause_request").is_valid(case["record"]) == (case["by"] == "code")


LIMIT_CHANGES = load("limit_change.json")


@named(LIMIT_CHANGES["valid"])
def test_a_valid_limit_change_is_accepted(case: dict[str, Any]) -> None:
    assert limit_change_problems(case["limit_change"]) == []


@named(LIMIT_CHANGES["invalid"])
def test_an_invalid_limit_change_is_refused(case: dict[str, Any]) -> None:
    assert limit_change_problems(case["record"]) != []
    assert validator("limit_change").is_valid(case["record"]) == (case["by"] == "code")


RESUMES = load("resume.json")


@named(RESUMES["valid"])
def test_a_valid_resume_is_accepted(case: dict[str, Any]) -> None:
    assert resume_problems(case["resume"]) == []


@named(RESUMES["invalid"])
def test_an_invalid_resume_is_refused(case: dict[str, Any]) -> None:
    assert resume_problems(case["record"]) != []
    assert validator("resume").is_valid(case["record"]) == (case["by"] == "code")


@named(REGISTRATIONS["valid"])
def test_a_valid_registration_is_accepted(case: dict[str, Any]) -> None:
    reg = case["registration"]
    assert registration_v2_problems(reg) == []
    assert body_hash(reg["body"]) == reg["id"]
    body = reg["body"]
    named_hash = body_hash(body["manifest"]) if "manifest" in body else body["manifest_hash"]
    assert named_hash == case["manifest_hash"] == MANIFESTS["valid"][0]["hash"]


@named(REGISTRATIONS["invalid"])
def test_an_invalid_registration_is_refused(case: dict[str, Any]) -> None:
    assert registration_v2_problems(case["record"]) != []
    assert validator("registration.v2").is_valid(case["record"]) == (case["by"] == "code")


@named(REGISTRATIONS["held"])
def test_a_registration_is_judged_by_what_the_reader_holds(case: dict[str, Any]) -> None:
    assert registration_v2_problems(case["registration"]) == []
    manifest = case["registration"]["body"]["manifest"]
    assert subaccount_uid_problem(manifest, case["held"]) == case["problem"]


@named(ITEMS["valid"])
def test_a_version_2_item_reproduces_id_and_signature(case: dict[str, Any]) -> None:
    sealed = seal(case["body"], KEY)
    assert (sealed["id"], sealed["signature"]) == (case["id"], case["signature"])
    assert client_order_id(case["id"]) == case["client_order_id"]
    validator("item.v2").validate(sealed)


@named(ITEMS["invalid"])
def test_an_invalid_version_2_item_is_refused(case: dict[str, Any]) -> None:
    assert not validator("item.v2").is_valid(case["record"])


def test_a_version_1_item_is_refused() -> None:
    for case in load("vectors.json")["cases"]:
        if case["schema"] == "item.v2":
            body = {k: v for k, v in case["body"].items() if k not in ("slot", "request_id")}
            assert not validator("item.v2").is_valid(seal({**body, "version": 1}, KEY))


@named(ORDERS["valid"])
def test_a_valid_order_request_is_accepted(case: dict[str, Any]) -> None:
    assert order_request_problems(case["request"]) == []


@named(ORDERS["invalid"])
def test_an_invalid_order_request_is_refused(case: dict[str, Any]) -> None:
    assert order_request_problems(case["record"]) != []


def test_a_version_2_key_request_names_the_manifest_and_its_slots() -> None:
    request = INTAKE["request"]
    validator("key_request.v2").validate(request)
    body, hosted = request["body"], MANIFESTS["valid"][0]
    assert body_hash(body) == request["id"]
    assert body["manifest"] == hosted["hash"]
    assert set(body["envelopes"]) == {k["slot"] for k in hosted["manifest"]["keys"]}


def private_key(pkcs8: str) -> ec.EllipticCurvePrivateKey:
    key = load_der_private_key(base64.b64decode(pkcs8), None)
    assert isinstance(key, ec.EllipticCurvePrivateKey)
    return key


def test_each_version_2_envelope_opens_only_for_its_slots_recipient() -> None:
    keys = {r: private_key(k) for r, k in INTAKE["private_keys_pkcs8"].items()}
    recipient = {"trade": "signer", "read": "supervisor"}
    for slot in MANIFESTS["valid"][0]["manifest"]["keys"]:
        envelope = INTAKE["request"]["envelopes"][slot["slot"]]
        assert envelope["recipient"] == recipient[slot["permission"]]
        assert body_hash(envelope) == INTAKE["request"]["body"]["envelopes"][slot["slot"]]
        opened = open_envelope(envelope, keys[envelope["recipient"]], envelope["recipient"])
        assert opened.secret == INTAKE["plaintext"]["secret"]
        other = "supervisor" if envelope["recipient"] == "signer" else "signer"
        with pytest.raises(ValueError):
            open_envelope(envelope, keys[other], other)


def test_a_version_1_key_request_or_registration_is_refused() -> None:
    request = {k: v for k, v in INTAKE["request"]["body"].items() if k != "manifest"}
    request = {**request, "version": 1, "envelopes": {"trade": "ab" * 32}}
    assert not validator("key_request.v2").is_valid(
        {"id": body_hash(request), "body": request, "envelopes": {}}
    )
    enable = REGISTRATIONS["valid"][0]["registration"]["body"]
    v1 = {k: v for k, v in enable.items() if k != "manifest"}
    v1 = {**v1, "version": 1, "subaccount": "sub-btc-01", "config_hash": "cd" * 32}
    assert not validator("registration.v2").is_valid({"id": body_hash(v1), "body": v1})


LIBRARY = load("library_key.json")


def test_a_key_id_is_the_hash_of_its_api_key() -> None:
    for case in LIBRARY["key_ids"]:
        assert key_id(case["api_key"]) == case["key_id"]


def opened(request: dict[str, Any]) -> Any:
    recipient = request["envelope"]["recipient"]
    own = intake_key(LIBRARY["private_keys_pkcs8"][recipient])
    return open_envelope(request["envelope"], own, recipient)


@named(LIBRARY["valid"])
def test_a_valid_library_request_is_accepted(case: dict[str, Any]) -> None:
    request = case["request"]
    assert library_key_problems(request) == []
    if request["body"]["action"] == "add":
        key = opened(request)
        assert (key.api_key, key.secret, key.passphrase) == tuple(
            case["opened"][f] for f in ("apiKey", "secret", "passphrase")
        )
        assert opened_key_problem(request["body"], key.api_key) is None
        other = "supervisor" if request["body"]["recipient"] == "signer" else "signer"
        with pytest.raises(ValueError):
            open_envelope(
                request["envelope"], intake_key(LIBRARY["private_keys_pkcs8"][other]), other
            )


@named(LIBRARY["invalid"])
def test_an_invalid_library_request_is_refused(case: dict[str, Any]) -> None:
    assert library_key_problems(case["record"]) != []
    assert validator("library_key").is_valid(case["record"]) == (case["by"] == "code")


@named(LIBRARY["opened"])
def test_an_add_is_refused_once_open_when_its_key_is_not_the_one_named(
    case: dict[str, Any],
) -> None:
    assert library_key_problems(case["request"]) == []
    key = opened(case["request"])
    assert key.api_key == case["opened"]["apiKey"]
    assert opened_key_problem(case["request"]["body"], key.api_key) == case["problem"]


BINDINGS = load("key_binding.json")


@named(BINDINGS["valid"])
def test_a_valid_key_binding_is_accepted_for_the_approved_manifest(case: dict[str, Any]) -> None:
    binding = case["binding"]
    assert key_binding_problems(binding) == []
    hosted = MANIFESTS["valid"][0]
    assert binding_manifest_problem(binding["body"], hosted["manifest"]) is None
    library = {c["key_id"] for c in LIBRARY["key_ids"]}
    assert set(binding["body"]["keys"].values()) <= library


@named(BINDINGS["invalid"])
def test_an_invalid_key_binding_is_refused(case: dict[str, Any]) -> None:
    assert key_binding_problems(case["record"]) != []
    assert validator("key_binding").is_valid(case["record"]) == (case["by"] == "code")


@named(BINDINGS["held"])
def test_a_key_binding_is_judged_by_the_manifest_the_reader_approved(
    case: dict[str, Any],
) -> None:
    assert key_binding_problems(case["binding"]) == []
    assert binding_manifest_problem(case["binding"]["body"], case["manifest"]) == case["problem"]


STATUSES = load("library_status.json")


@named(STATUSES["valid"])
def test_a_holders_report_about_a_library_key_is_accepted(case: dict[str, Any]) -> None:
    assert library_status_problems(case["status"]) == []
    assert case["status"]["key_id"] in {c["key_id"] for c in LIBRARY["key_ids"]}


@named(STATUSES["invalid"])
def test_a_malformed_report_about_a_library_key_is_refused(case: dict[str, Any]) -> None:
    assert library_status_problems(case["record"]) != []
