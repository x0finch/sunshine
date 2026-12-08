"""Hashing, signing and chain checks for items and receipts (schemas in /contracts).

The signing machine and the approval page compute the same hashes in TypeScript; the
shared vectors in /contracts/vectors keep the three in step.
"""

from __future__ import annotations

import base64
import hashlib
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

import rfc8785
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

GENESIS = "0" * 64
# OKX accepts at most 32 alphanumerics in clOrdId.
CLIENT_ORDER_ID_LENGTH = 32


def body_hash(body: Mapping[str, Any]) -> str:
    return hashlib.sha256(rfc8785.dumps(body)).hexdigest()


def client_order_id(item_id: str) -> str:
    return item_id[:CLIENT_ORDER_ID_LENGTH]


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def seal(body: Mapping[str, Any], key: Ed25519PrivateKey) -> dict[str, Any]:
    """The stored form: the body, its hash as id, and a signature over the hash."""
    digest = body_hash(body)
    return {"id": digest, "body": dict(body), "signature": _b64(key.sign(bytes.fromhex(digest)))}


def verify(sealed: Mapping[str, Any], key: Ed25519PublicKey) -> bool:
    """True only if the id is the body's hash and the signature over it is valid."""
    digest = body_hash(sealed["body"])
    if digest != sealed["id"]:
        return False
    try:
        key.verify(_unb64(sealed["signature"]), bytes.fromhex(digest))
    except (InvalidSignature, ValueError):
        return False
    return True


@dataclass(frozen=True, slots=True)
class ChainHead:
    seq: int
    id: str


class ChainBroken(Exception):
    """A receipt is unsigned, out of order, or the chain does not end where it should."""


def verify_chain(
    receipts: Iterable[Mapping[str, Any]], key: Ed25519PublicKey, known: ChainHead | None
) -> ChainHead | None:
    """Check every receipt from the first and return the last.

    `known` is the head remembered outside the item store; a chain that ends before it
    lost its tail, and one that does not pass through it was replaced.
    """
    prev, expected_seq, head = GENESIS, 0, None
    for receipt in receipts:
        body = receipt["body"]
        if not verify(receipt, key):
            raise ChainBroken(f"receipt {body.get('seq')}: bad signature or id")
        if body["seq"] != expected_seq or body["prev"] != prev:
            raise ChainBroken(f"receipt {body['seq']}: expected seq {expected_seq} after {prev}")
        if known is not None and body["seq"] == known.seq and receipt["id"] != known.id:
            raise ChainBroken(f"receipt {known.seq}: differs from the remembered head")
        prev, expected_seq = receipt["id"], expected_seq + 1
        head = ChainHead(body["seq"], receipt["id"])
    if known is not None and (head is None or head.seq < known.seq):
        raise ChainBroken(f"chain ends before the remembered head {known.seq}")
    return head
