"""The version 2 contract vectors: every valid case is accepted and its hash reproduced, every
invalid case refused, by the same checks the engine runs on what it receives."""

from __future__ import annotations

import json
import pathlib
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.items.codec import body_hash, client_order_id, seal
from arb.items.contracts import (
    bundle_problems,
    command_request_problems,
    is_hosted,
    is_source,
    key_id,
    library_key_problems,
    library_status_problems,
    manifest_problems,
    opened_key_problem,
    order_request_problems,
    panel_problems,
    registration_problems,
    report_problems,
    resume_problems,
    source_enable_problems,
    source_manifest_problems,
    subaccount_uid_problem,
    validator,
)
from arb.supervisor.envelope import intake_key, open_envelope

VECTORS = pathlib.Path(__file__).resolve().parents[3] / "contracts" / "vectors"


def load(name: str) -> dict[str, Any]:
    return json.loads((VECTORS / name).read_text())


MANIFESTS, BUNDLES = load("manifest.json"), load("code_bundle.json")
REGISTRATIONS, ITEMS = load("registration.v3.json"), load("item.v3.json")
ORDERS = load("order_request.json")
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


def test_a_manifest_with_code_is_hosted_and_names_the_vector_bundle() -> None:
    hosted, remote = (c["manifest"] for c in MANIFESTS["valid"][:2])
    assert is_hosted(hosted) and not is_hosted(remote)
    assert hosted["code"]["hash"] == BUNDLES["valid"][0]["hash"]


SOURCES = load("source_manifest.json")


@named(SOURCES["valid"])
def test_a_valid_source_manifest_is_accepted_and_its_hash_reproduced(case: dict[str, Any]) -> None:
    assert source_manifest_problems(case["manifest"]) == []
    assert body_hash(case["manifest"]) == case["hash"]
    assert is_source(case["manifest"])


@named(SOURCES["invalid"])
def test_an_invalid_source_manifest_is_refused(case: dict[str, Any]) -> None:
    assert source_manifest_problems(case["record"]) != []
    assert validator("source_manifest").is_valid(case["record"]) == (case["by"] == "code")


def test_a_strategy_and_a_source_never_pass_as_each_other() -> None:
    for case in MANIFESTS["valid"]:
        assert not is_source(case["manifest"])
        assert source_manifest_problems(case["manifest"]) != []
    for case in SOURCES["valid"]:
        assert manifest_problems(case["manifest"]) != []


def test_a_registration_refuses_a_source_manifest_however_it_is_otherwise_right() -> None:
    enable = REGISTRATIONS["valid"][0]["registration"]["body"]
    for case in SOURCES["valid"]:
        source = case["manifest"]
        body = {**enable, "strategy": source["id"], "manifest": source}
        assert registration_problems({"id": body_hash(body), "body": body}) != []


SOURCE_ENABLES = load("source_enable.json")


@named(SOURCE_ENABLES["valid"])
def test_a_valid_source_enable_is_accepted_and_names_the_vector_manifest(
    case: dict[str, Any],
) -> None:
    request = case["source_enable"]
    assert source_enable_problems(request) == []
    assert request["body"]["manifest_hash"] == SOURCES["valid"][0]["hash"]
    assert request["body"]["strategy"] == SOURCES["valid"][0]["manifest"]["id"]


@named(SOURCE_ENABLES["invalid"])
def test_an_invalid_source_enable_is_refused(case: dict[str, Any]) -> None:
    assert source_enable_problems(case["record"]) != []
    assert validator("source_enable").is_valid(case["record"]) == (case["by"] == "code")


def test_a_registration_and_a_source_enable_never_pass_as_each_other() -> None:
    for case in REGISTRATIONS["valid"]:
        assert source_enable_problems(case["registration"]) != []
    for case in SOURCE_ENABLES["valid"]:
        assert registration_problems(case["source_enable"]) != []


CARDS = load("card.json")


@named(CARDS["valid"])
def test_a_valid_dashboard_card_is_accepted(case: dict[str, Any]) -> None:
    assert validator("card").is_valid(case["card"])


@named(CARDS["invalid"])
def test_an_invalid_dashboard_card_is_refused(case: dict[str, Any]) -> None:
    assert not validator("card").is_valid(case["record"])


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


COMMAND_REQUESTS = load("command_request.json")


@named(COMMAND_REQUESTS["valid"])
def test_a_valid_command_press_is_accepted(case: dict[str, Any]) -> None:
    assert command_request_problems(case["command_request"]) == []


@named(COMMAND_REQUESTS["invalid"])
def test_an_invalid_command_press_is_refused(case: dict[str, Any]) -> None:
    assert command_request_problems(case["record"]) != []
    assert validator("command_request").is_valid(case["record"]) == (case["by"] == "code")


PANELS = load("panel.json")


@named(PANELS["valid"])
def test_a_valid_panel_is_accepted(case: dict[str, Any]) -> None:
    assert panel_problems(case["panel"]) == []


@named(PANELS["invalid"])
def test_an_invalid_panel_is_refused(case: dict[str, Any]) -> None:
    assert panel_problems(case["record"]) != []
    assert validator("panel").is_valid(case["record"]) == (case["by"] == "code")


REPORTS = load("report.json")


@named(REPORTS["valid"])
def test_a_valid_report_is_accepted(case: dict[str, Any]) -> None:
    assert report_problems(case["report"]) == []


@named(REPORTS["invalid"])
def test_an_invalid_report_is_refused(case: dict[str, Any]) -> None:
    assert report_problems(case["record"]) != []
    assert validator("report").is_valid(case["record"]) == (case["by"] == "code")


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
    assert registration_problems(reg) == []
    assert body_hash(reg["body"]) == reg["id"]
    body = reg["body"]
    named_hash = body_hash(body["manifest"]) if "manifest" in body else body["manifest_hash"]
    assert named_hash == case["manifest_hash"]
    assert named_hash in {c["hash"] for c in MANIFESTS["valid"]}


@named(REGISTRATIONS["invalid"])
def test_an_invalid_registration_is_refused(case: dict[str, Any]) -> None:
    assert registration_problems(case["record"]) != []
    assert validator("registration.v3").is_valid(case["record"]) == (case["by"] == "code")


@named(REGISTRATIONS["held"])
def test_a_registration_is_judged_by_what_the_reader_holds(case: dict[str, Any]) -> None:
    assert registration_problems(case["registration"]) == []
    enable = case["registration"]["body"]
    assert subaccount_uid_problem(enable, case["held"]) == case["problem"]


@named(ITEMS["valid"])
def test_a_version_3_item_reproduces_id_and_signature(case: dict[str, Any]) -> None:
    sealed = seal(case["body"], KEY)
    assert (sealed["id"], sealed["signature"]) == (case["id"], case["signature"])
    assert client_order_id(case["id"]) == case["client_order_id"]
    validator("item.v3").validate(sealed)


@named(ITEMS["invalid"])
def test_an_invalid_version_3_item_is_refused(case: dict[str, Any]) -> None:
    assert not validator("item.v3").is_valid(case["record"])


def test_an_item_of_an_earlier_version_is_refused() -> None:
    body = ITEMS["valid"][0]["body"]
    for version in (1, 2):
        assert not validator("item.v3").is_valid(seal({**body, "version": version}, KEY))


@named(ORDERS["valid"])
def test_a_valid_order_request_is_accepted(case: dict[str, Any]) -> None:
    assert order_request_problems(case["request"]) == []


@named(ORDERS["invalid"])
def test_an_invalid_order_request_is_refused(case: dict[str, Any]) -> None:
    assert order_request_problems(case["record"]) != []


def test_an_earlier_registration_is_refused() -> None:
    enable = REGISTRATIONS["valid"][0]["registration"]["body"]
    for version in (1, 2):
        old = {**enable, "version": version}
        assert not validator("registration.v3").is_valid({"id": body_hash(old), "body": old})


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


STATUSES = load("library_status.json")


@named(STATUSES["valid"])
def test_a_holders_report_about_a_library_key_is_accepted(case: dict[str, Any]) -> None:
    assert library_status_problems(case["status"]) == []
    assert case["status"]["key_id"] in {c["key_id"] for c in LIBRARY["key_ids"]}


@named(STATUSES["invalid"])
def test_a_malformed_report_about_a_library_key_is_refused(case: dict[str, Any]) -> None:
    assert library_status_problems(case["record"]) != []
