from __future__ import annotations

import copy
import json
import pathlib
from typing import Any

import pytest
import rfc8785
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

from arb.items.codec import (
    GENESIS,
    ChainBroken,
    ChainHead,
    body_hash,
    client_order_id,
    seal,
    verify,
    verify_chain,
)

CONTRACTS = pathlib.Path(__file__).resolve().parents[3] / "contracts"
VECTORS = json.loads((CONTRACTS / "vectors" / "vectors.json").read_text())
KEY = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(VECTORS["test_private_key_seed"]))
PUBLIC = KEY.public_key()


def validator(name: str) -> Draft202012Validator:
    schemas = {p.name: json.loads(p.read_text()) for p in (CONTRACTS / "schemas").glob("*.json")}
    registry: Registry[Any] = Registry().with_resources(
        (s["$id"], Resource.from_contents(s)) for s in schemas.values()
    )
    return Draft202012Validator(schemas[f"{name}.schema.json"], registry=registry)


@pytest.mark.parametrize("case", VECTORS["cases"], ids=lambda c: c["name"])
def test_vectors_reproduce(case: dict[str, Any]) -> None:
    assert rfc8785.dumps(case["body"]).decode() == case["canonical"]
    sealed = seal(case["body"], KEY)
    assert sealed["id"] == case["id"]
    assert sealed["signature"] == case["signature"]
    if case["schema"] == "item.v2":
        assert client_order_id(case["id"]) == case["client_order_id"]
    validator(case["schema"]).validate(sealed)


def test_vector_key_is_the_published_test_key() -> None:
    assert PUBLIC.public_bytes_raw().hex() == VECTORS["test_public_key"]


def item(nonce: int = 7, **changes: Any) -> dict[str, Any]:
    body = copy.deepcopy(VECTORS["cases"][0]["body"])
    body["nonce"] = nonce
    body.update(changes)
    return body


@pytest.mark.parametrize(
    ("path", "value"),
    [
        (("action", "order", "price"), 0.0155),
        (("action", "order", "price"), "0.01550"),
        (("action", "order", "size"), "-1"),
        (("expires_at",), "2026-12-08T09:15:00.5Z"),
        (("expires_at",), "2026-12-08T17:15:00+08:00"),
        (("env",), "production"),
        (("nonce",), 2**53),
        (("strategy",), "../other"),
    ],
)
def test_schema_rejects_ambiguous_or_foreign_values(path: tuple[str, ...], value: Any) -> None:
    body = item()
    target = body
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    unsealed = {"id": GENESIS, "body": body, "signature": "A" * 86}
    assert not validator("item.v2").is_valid(unsealed)


def test_encoding_refuses_integers_javascript_cannot_hold() -> None:
    with pytest.raises(rfc8785.IntegerDomainError):
        body_hash(item(nonce=2**53))


def test_schema_rejects_unknown_fields_and_a_reprice_without_parent() -> None:
    assert not validator("item.v2").is_valid(seal(item(extra="x"), KEY))
    body = item()
    body["action"] = {"kind": "reprice", "price": "0.015"}
    assert not validator("item.v2").is_valid(seal(body, KEY))


def test_any_change_breaks_the_signature() -> None:
    sealed = seal(item(), KEY)
    assert verify(sealed, PUBLIC)
    sealed["body"]["action"]["order"]["size"] = "13"
    assert not verify(sealed, PUBLIC)
    other = seal(item(), Ed25519PrivateKey.generate())
    assert not verify(other, PUBLIC)
    swapped = seal(item(), KEY) | {"id": body_hash(item(nonce=8))}
    assert not verify(swapped, PUBLIC)


def chain(length: int) -> list[dict[str, Any]]:
    receipts, prev = [], GENESIS
    for seq in range(length):
        body = {
            "version": 1,
            "type": "receipt",
            "seq": seq,
            "prev": prev,
            "ts": "2026-12-08T09:00:00Z",
            "status": "accepted",
            "item": "a" * 64,
        }
        receipts.append(seal(body, KEY))
        prev = receipts[-1]["id"]
    return receipts


def test_an_intact_chain_returns_its_head() -> None:
    receipts = chain(3)
    head = verify_chain(receipts, PUBLIC, ChainHead(1, receipts[1]["id"]))
    assert head == ChainHead(2, receipts[2]["id"])
    assert verify_chain([], PUBLIC, None) is None


def test_a_removed_or_reordered_receipt_breaks_the_chain() -> None:
    receipts = chain(3)
    with pytest.raises(ChainBroken):
        verify_chain([receipts[0], receipts[2]], PUBLIC, None)
    with pytest.raises(ChainBroken):
        verify_chain([receipts[1], receipts[0]], PUBLIC, None)


def test_a_cut_tail_or_a_replaced_chain_breaks_against_the_remembered_head() -> None:
    receipts = chain(3)
    head = ChainHead(2, receipts[2]["id"])
    with pytest.raises(ChainBroken):
        verify_chain(receipts[:2], PUBLIC, head)
    with pytest.raises(ChainBroken):
        verify_chain([], PUBLIC, head)
    forged = seal(receipts[2]["body"] | {"status": "rejected"}, KEY)
    with pytest.raises(ChainBroken):
        verify_chain([*receipts[:2], forged], PUBLIC, head)


def test_a_receipt_signed_by_another_key_breaks_the_chain() -> None:
    receipts = chain(2)
    receipts[1] = seal(receipts[1]["body"], Ed25519PrivateKey.generate())
    with pytest.raises(ChainBroken):
        verify_chain(receipts, PUBLIC, None)
