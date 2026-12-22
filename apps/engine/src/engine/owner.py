"""Whether the owner's passkey signed exactly this, checked against the key a human put in the
configuration: the frontend's word is never enough."""

from __future__ import annotations

import base64
import hashlib
from collections.abc import Mapping
from typing import Any

import cbor2
import rfc8785
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from webauthn import verify_authentication_response

from engine.config import Config

# The same lists as packages/shared/src/requests.ts; a kind in neither is refused.
SIGNED = frozenset({"approve", "roll_back", "command", "lift", "sign_order", "add_key", "set_keys"})
# These two are signed on the signing page, where a trade key is typed and opened.
ON_THE_SIGNING_PAGE = frozenset({"sign_order", "add_key"})
# Said by an agent, not asked by the owner: a strategy hears it, and nothing else may follow.
TOLD = frozenset({"tell"})
PLAIN = frozenset({"reject_order", "reject_version", "ban", "stop", "rename", "remove_key"})


def b64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def hash_of(value: Any) -> bytes:
    return hashlib.sha256(rfc8785.dumps(value)).digest()


def _cose(spki: str) -> bytes:
    key = serialization.load_der_public_key(b64url(spki))
    if not isinstance(key, ec.EllipticCurvePublicKey) or key.curve.name != "secp256r1":
        raise ValueError("the owner's passkey must be P-256")
    n = key.public_numbers()
    return cbor2.dumps({1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32), -3: n.y.to_bytes(32)})


def signed_by_owner(
    request: Mapping[str, Any], assertion: Mapping[str, str] | None, config: Config
) -> bool:
    if assertion is None:
        return False
    key = next((k for k in config.owner if k.credential_id == assertion["credentialId"]), None)
    if key is None:
        return False
    # A console someone took over cannot collect a signature meant for the signing page.
    origin = config.sign_origin if request["kind"] in ON_THE_SIGNING_PAGE else config.origin
    try:
        verify_authentication_response(
            credential={
                "id": key.credential_id,
                "rawId": key.credential_id,
                "type": "public-key",
                "response": {
                    "authenticatorData": assertion["authenticatorData"],
                    "clientDataJSON": assertion["clientDataJson"],
                    "signature": assertion["signature"],
                },
            },
            expected_challenge=hash_of(request),
            expected_rp_id=config.rp_id,
            expected_origin=origin,
            credential_public_key=_cose(key.spki),
            credential_current_sign_count=0,
            require_user_verification=True,
        )
    except Exception:
        return False
    return True
