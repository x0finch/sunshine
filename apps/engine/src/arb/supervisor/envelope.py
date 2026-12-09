"""Opens the browser's key envelopes (contracts/schemas/key_request.schema.json)."""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import rfc8785
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

RECIPIENT = {"trade": "signer", "read": "supervisor"}


@dataclass(frozen=True)
class ApiKey:
    api_key: str
    secret: str
    passphrase: str

    def fingerprint(self) -> str:
        return fingerprint(self.api_key)


def fingerprint(api_key: str) -> str:
    return hashlib.sha256(api_key.encode()).hexdigest()[:12]


def _hash(value: Mapping[str, Any]) -> str:
    return hashlib.sha256(rfc8785.dumps(dict(value))).hexdigest()


def envelope_hash(envelope: Mapping[str, Any]) -> str:
    return _hash(envelope)


def request_id(body: Mapping[str, Any]) -> str:
    return _hash(body)


def open_envelope(
    envelope: Mapping[str, Any], own: ec.EllipticCurvePrivateKey, recipient: str
) -> ApiKey:
    if envelope.get("recipient") != recipient:
        raise ValueError(f"envelope is for {envelope.get('recipient')}")
    epk = base64.b64decode(envelope["epk"])
    peer = serialization.load_der_public_key(epk)
    if not isinstance(peer, ec.EllipticCurvePublicKey) or not isinstance(peer.curve, ec.SECP256R1):
        raise ValueError("not a P-256 key")
    shared = own.exchange(ec.ECDH(), peer)
    wrap = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=epk,
        info=f"sunshine/key-intake/v1/{recipient}".encode(),
    ).derive(shared)
    plain = AESGCM(wrap).decrypt(
        base64.b64decode(envelope["iv"]), base64.b64decode(envelope["ct"]), recipient.encode()
    )
    parsed = json.loads(plain)
    fields = [parsed.get(f) for f in ("apiKey", "secret", "passphrase")]
    if not all(isinstance(f, str) and f for f in fields):
        raise ValueError("incomplete key")
    return ApiKey(*fields)


def intake_key(pkcs8_b64: str) -> ec.EllipticCurvePrivateKey:
    key = serialization.load_der_private_key(base64.b64decode(pkcs8_b64), password=None)
    if not isinstance(key, ec.EllipticCurvePrivateKey):
        raise ValueError("the intake key must be a P-256 private key")
    return key


def check_request(
    request_id_: str,
    body: Mapping[str, Any],
    role: str,
    envelope: Mapping[str, Any],
    now: datetime,
    recipient: str | None = None,
) -> str | None:
    """Why the request is refused, or None. The passkey is checked separately, over the id.

    In version 1 `role` is trade or read and names the recipient; in version 2 it is a slot of
    the approved manifest, and the caller names the recipient its permission sends it to.
    """
    if body.get("version") not in (1, 2) or body.get("type") != "key_request":
        return "not a key request"
    if request_id(body) != request_id_:
        return "id does not match the body"
    expires = datetime.fromisoformat(str(body.get("expires_at", "")).replace("Z", "+00:00"))
    if expires <= now:
        return "expired"
    if body.get("envelopes", {}).get(role) != envelope_hash(envelope):
        return "envelope does not match the signed hash"
    if envelope.get("recipient") != (recipient or RECIPIENT.get(role)):
        return "wrong recipient"
    return None
